import { withoutLaneScope } from "./helpers/runner-scope.mjs"
import { describe, it, before, after } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import {
  DEFAULT_LOCK_TTL_MS,
  acquireLocks,
  getPrFlowConfig,
  readProjectConfig,
  installGitHooks,
  isLockExpired,
  parseCsvList,
  buildReviewArtifactId,
  checkLockConflicts,
  findAvailableLane,
  getLaneConfigs,
  runPush,
  withFileLock,
} from "../src/brain_train/core.mjs"
import { withTrackedInit } from "./helpers/legacy-init.mjs"

const CLOCK_JUMP_PRELOAD = path.resolve("test/helpers/clock-jump-after-event.mjs")

// ──────────────────────────────────────────────
// Helpers
// ──────────────────────────────────────────────

async function makeTmpDir() {
  return fs.mkdtemp(path.join(os.tmpdir(), "btrain-test-"))
}

async function rmDir(dirPath) {
  await fs.rm(dirPath, { recursive: true, force: true })
}

async function runBtrain(args, cwd, envOverrides = {}, { nodeArgs = [] } = {}) {
  const { execFile } = await import("node:child_process")
  const { promisify } = await import("node:util")
  const exec = promisify(execFile)
  try {
    const result = await exec("node", [...nodeArgs, path.resolve("src/brain_train/cli.mjs"), ...withTrackedInit(args)], {
      cwd,
      env: { ...withoutLaneScope(), BRAIN_TRAIN_HOME: path.join(cwd, ".btrain-test-home"), ...envOverrides },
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

// A PR number on a lane with no local approval behind it. `handoff update
// --pr` refuses that now, so a fixture that needs to start from a linked lane
// writes the number into the handoff file as an older btrain would have left
// it. What such fixtures cover is the transition contract, not how the link
// was obtained.
async function seedLegacyPrLink(repoRoot, lane, prNumber, { stateRoot = ".claude/collab" } = {}) {
  const file = path.join(repoRoot, stateRoot, `HANDOFF_${String(lane).toUpperCase()}.md`)
  const content = await fs.readFile(file, "utf8")
  assert.match(content, /^Last Updated: /m)
  await fs.writeFile(file, /^PR: /m.test(content)
    ? content.replace(/^PR: .*$/m, `PR: ${prNumber}`)
    : content.replace(/^Last Updated: /m, `PR: ${prNumber}\nLast Updated: `))
}

// A PR-flow status with no designated transition behind it: the state an
// older btrain could leave in a handoff file. Spec 023 WS3 retired L4 for
// these targets, so the CLI no longer produces it and the snapshot is
// written straight into the file, as seedLegacyPrLink above does.
async function seedLaneStatus(repoRoot, lane, status, { stateRoot = ".claude/collab" } = {}) {
  const file = path.join(repoRoot, stateRoot, `HANDOFF_${String(lane).toUpperCase()}.md`)
  const content = await fs.readFile(file, "utf8")
  const current = content.indexOf("## Current")
  assert.ok(current >= 0, "the handoff file has a Current section")
  await fs.writeFile(
    file,
    content.slice(0, current) + content.slice(current).replace(/^Status: .*$/m, `Status: ${status}`),
  )
}

async function runGit(args, cwd, envOverrides = {}) {
  const { execFile } = await import("node:child_process")
  const { promisify } = await import("node:util")
  const exec = promisify(execFile)
  try {
    const result = await exec("git", args, {
      cwd,
      env: { ...withoutLaneScope(), ...envOverrides },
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

async function runShellScript(scriptPath, args, cwd, envOverrides = {}) {
  const { execFile } = await import("node:child_process")
  const { promisify } = await import("node:util")
  const exec = promisify(execFile)
  try {
    const result = await exec("bash", [path.resolve(scriptPath), ...args], {
      cwd,
      env: { ...withoutLaneScope(), ...envOverrides },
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
  await fs.writeFile(filePath, content, "utf8")
  await fs.chmod(filePath, 0o755)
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

async function setHandoffPath(tmpDir, relativeHandoffPath) {
  const tomlPath = path.join(tmpDir, ".btrain", "project.toml")
  const defaultHandoffPath = path.join(tmpDir, ".claude", "collab", "HANDOFF_A.md")
  const nextHandoffPath = path.join(tmpDir, relativeHandoffPath)
  let toml = await fs.readFile(tomlPath, "utf8")

  // Replace the top-level handoff_path (before [agents] section)
  toml = toml.replace(
    /^handoff_path = ".*"/m,
    `handoff_path = "${relativeHandoffPath.replaceAll("\\", "/")}"`,
  )
  // Remove entire [lanes] block to test single-file custom handoff path
  toml = toml.replace(/\n\[lanes\][\s\S]*$/, "\n")

  await fs.writeFile(tomlPath, toml, "utf8")
  await fs.mkdir(path.dirname(nextHandoffPath), { recursive: true })
  await fs.rename(defaultHandoffPath, nextHandoffPath)

  return nextHandoffPath
}

async function disableLanes(tmpDir) {
  const tomlPath = path.join(tmpDir, ".btrain", "project.toml")
  const toml = await fs.readFile(tomlPath, "utf8")
  await fs.writeFile(tomlPath, toml.replace(/\n\[lanes\][\s\S]*$/, "\n"), "utf8")
}

async function enablePrFlow(tmpDir) {
  const tomlPath = path.join(tmpDir, ".btrain", "project.toml")
  const toml = await fs.readFile(tomlPath, "utf8")
  await fs.writeFile(tomlPath, `${toml.trimEnd()}

[pr_flow]
enabled = true
base = "main"
required_bots = ["codex", "unblocked"]

[pr_flow.bots.codex]
aliases = ["chatgpt-codex-connector[bot]", "chatgpt-codex-connector"]
request_body = "@codex review"

[pr_flow.bots.unblocked]
aliases = ["unblocked[bot]", "unblocked"]
request_body = "@unblocked review again"
`, "utf8")
}

async function configureGitIdentity(tmpDir) {
  await runGit(["config", "user.name", "Test Bot"], tmpDir)
  await runGit(["config", "user.email", "test@example.com"], tmpDir)
}

async function readJsonLines(filePath) {
  const content = await fs.readFile(filePath, "utf8")
  return content
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line))
}

function replaceCurrentSection(content, sectionText) {
  return content.replace(/## Current[\s\S]*?(?=\n## |\s*$)/, sectionText)
}

function buildNeedsReviewArgs(tmpDir, {
  actor,
  reviewer,
  lane,
  base = "feat/test-review",
  changed = ["src/feature.ts - implement the requested change"],
  verification = ["node --test test/core.test.mjs"],
  gap = ["Did not rerun manual smoke validation"],
  why = ["The lane is ready for targeted review."],
  reviewAsk = ["Check the targeted behavior and any regressions."],
} = {}) {
  const args = ["handoff", "update", "--repo", tmpDir, "--status", "needs-review"]
  if (lane) {
    args.push("--lane", lane)
  }
  if (actor) {
    args.push("--actor", actor)
  }
  if (reviewer) {
    args.push("--reviewer", reviewer)
  }
  if (base) {
    args.push("--base", base)
  }
  args.push("--preflight")
  for (const item of changed) {
    args.push("--changed", item)
  }
  for (const item of verification) {
    args.push("--verification", item)
  }
  for (const item of gap) {
    args.push("--gap", item)
  }
  for (const item of why) {
    args.push("--why", item)
  }
  for (const item of reviewAsk) {
    args.push("--review-ask", item)
  }
  return args
}

function buildRepairNeededArgs(tmpDir, {
  actor,
  lane,
  reasonCode = "invalid-handoff",
  reasonTags = [],
} = {}) {
  const args = ["handoff", "update", "--repo", tmpDir, "--status", "repair-needed", "--reason-code", reasonCode]
  if (lane) {
    args.push("--lane", lane)
  }
  for (const tag of reasonTags) {
    args.push("--reason-tag", tag)
  }
  if (actor) {
    args.push("--actor", actor)
  }
  return args
}

async function setupFakeLaunchctl(baseDir) {
  const binDir = path.join(baseDir, "fake-bin")
  const launchctlPath = path.join(binDir, "launchctl")
  await fs.mkdir(binDir, { recursive: true })
  await writeExecutable(
    launchctlPath,
    `#!/bin/bash
set -euo pipefail
printf '%s\\n' "$*" >> "$FAKE_LAUNCHCTL_LOG"
if [ "\${1:-}" = "print" ]; then
  IFS=',' read -r -a labels <<< "\${FAKE_LAUNCHCTL_ACTIVE_LABELS:-}"
  for label in "\${labels[@]}"; do
    if [ -n "$label" ] && [[ "\${2:-}" == */"$label" ]]; then
      exit 0
    fi
  done
  exit 1
fi
exit 0
`,
  )
  return binDir
}

async function setupBtrainShim(baseDir) {
  const binDir = path.join(baseDir, "btrain-bin")
  const shimPath = path.join(binDir, "btrain")
  await fs.mkdir(binDir, { recursive: true })
  await writeExecutable(
    shimPath,
    `#!/bin/bash
set -euo pipefail
node "${path.resolve("src/brain_train/cli.mjs")}" "$@"
`,
  )
  return binDir
}

// ──────────────────────────────────────────────
// Unit tests: parseCsvList
// ──────────────────────────────────────────────

describe("parseCsvList", () => {
  it("returns empty array for empty string", () => {
    assert.deepStrictEqual(parseCsvList(""), [])
  })

  it("returns empty array for null/undefined", () => {
    assert.deepStrictEqual(parseCsvList(null), [])
    assert.deepStrictEqual(parseCsvList(undefined), [])
  })

  it("parses comma-separated values", () => {
    assert.deepStrictEqual(parseCsvList("a.mjs, b.mjs, c.mjs"), ["a.mjs", "b.mjs", "c.mjs"])
  })

  it("trims whitespace from items", () => {
    assert.deepStrictEqual(parseCsvList("  foo ,  bar  "), ["foo", "bar"])
  })

  it("filters out empty segments", () => {
    assert.deepStrictEqual(parseCsvList("a,,b,"), ["a", "b"])
  })

  it("handles single item", () => {
    assert.deepStrictEqual(parseCsvList("core.mjs"), ["core.mjs"])
  })
})

// ──────────────────────────────────────────────
// Integration tests: btrain init
// ──────────────────────────────────────────────

describe("btrain init", () => {
  let tmpDir

  before(async () => {
    tmpDir = await makeTmpDir()
    // Create a minimal git repo so findRepoRoot works
    const { execFile } = await import("node:child_process")
    const { promisify } = await import("node:util")
    const exec = promisify(execFile)
    await exec("git", ["init", tmpDir])
  })

  after(async () => {
    await rmDir(tmpDir)
  })

  it("creates all required files", async () => {
    const { stdout } = await runBtrain(["init", tmpDir], tmpDir)

    assert.ok(stdout.includes("Initialized"), `Expected 'Initialized' in output: ${stdout}`)

    // Check files exist
    const agentsPath = path.join(tmpDir, "AGENTS.md")
    const claudePath = path.join(tmpDir, "CLAUDE.md")
    const handoffPath = path.join(tmpDir, ".claude", "collab", "HANDOFF_A.md")
    const tomlPath = path.join(tmpDir, ".btrain", "project.toml")

    await assert.doesNotReject(fs.access(agentsPath), "AGENTS.md should exist")
    await assert.doesNotReject(fs.access(claudePath), "CLAUDE.md should exist")
    await assert.doesNotReject(fs.access(handoffPath), "HANDOFF_A.md should exist")
    await assert.doesNotReject(fs.access(tomlPath), "project.toml should exist")
  })

  it("copies the bundled skill pack by default and excludes the multispeaker skill", async () => {
    await assert.doesNotReject(
      fs.access(path.join(tmpDir, ".claude", "skills", "context-scout", "SKILL.md")),
      "Claude-facing context-scout skill should exist",
    )
    await assert.doesNotReject(
      fs.access(path.join(tmpDir, ".agents", "skills", "context-scout", "SKILL.md")),
      "Codex-facing context-scout skill should exist",
    )
    await assert.doesNotReject(
      fs.access(path.join(tmpDir, ".claude", "skills", "pre-handoff", "SKILL.md")),
      "pre-handoff skill should exist",
    )
    await assert.doesNotReject(
      fs.access(path.join(tmpDir, ".agents", "skills", "pre-handoff", "SKILL.md")),
      "Codex-facing pre-handoff skill should exist",
    )
    await assert.doesNotReject(
      fs.access(path.join(tmpDir, ".agents", "skills", "bug-rca", "SKILL.md")),
      "Codex-facing bug-rca skill should exist",
    )
    await assert.doesNotReject(
      fs.access(path.join(tmpDir, ".agents", "skills", "feedback-triage", "SKILL.md")),
      "Codex-facing feedback-triage skill should exist",
    )
    await assert.doesNotReject(
      fs.access(path.join(tmpDir, ".claude", "skills", "tessl__webapp-testing", "scripts", "with_server.py")),
      "webapp-testing helper should exist",
    )
    await assert.doesNotReject(
      fs.access(path.join(tmpDir, ".claude", "skills", "tessl__yeet", "agents", "openai.yaml")),
      "yeet metadata should exist",
    )
    await assert.rejects(
      fs.access(
        path.join(
          tmpDir,
          ".claude",
          "skills",
          "create-multi-speaker-static-recordings-using-tts",
          "SKILL.md",
        ),
      ),
      "excluded multispeaker skill should not exist",
    )
  })

  it("scaffolds the local dashboard and agentchattr toolchain by default", async () => {
    await assert.doesNotReject(
      fs.access(path.join(tmpDir, "scripts", "serve-dashboard.js")),
      "dashboard entrypoint should exist",
    )
    await assert.doesNotReject(
      fs.access(path.join(tmpDir, "scripts", "handoff-history-watcher.mjs")),
      "handoff history watcher should exist",
    )
    await assert.doesNotReject(
      fs.access(path.join(tmpDir, "scripts", "install-handoff-history-launch-agent.sh")),
      "handoff history launch-agent installer should exist",
    )
    await assert.doesNotReject(
      fs.access(path.join(tmpDir, "scripts", "register-handoff-watch-path.sh")),
      "handoff history watch registration helper should exist",
    )
    await assert.doesNotReject(
      fs.access(path.join(tmpDir, ".claude", "scripts", "unblocked-context.sh")),
      "Unblocked context helper should exist",
    )
    await assert.doesNotReject(
      fs.access(path.join(tmpDir, ".claude", "scripts", "zvec-context.sh")),
      "optional zvec-grep context helper should exist",
    )
    assert.notEqual(
      (await fs.stat(path.join(tmpDir, ".claude", "scripts", "zvec-context.sh"))).mode & 0o111,
      0,
      "optional zvec-grep context helper should be executable",
    )
    await assert.doesNotReject(
      fs.access(path.join(tmpDir, "agentchattr", "run.py")),
      "agentchattr runner should exist",
    )
    await assert.doesNotReject(
      fs.access(path.join(tmpDir, "agentchattr", "macos-linux", "start_codex.sh")),
      "agentchattr launcher should exist",
    )
  })

  it("adds agentchattr runtime ignores to .gitignore", async () => {
    const gitignore = await fs.readFile(path.join(tmpDir, ".gitignore"), "utf8")
    assert.ok(gitignore.includes("agentchattr/data/"), gitignore)
    assert.ok(gitignore.includes("agentchattr/.venv/"), gitignore)
    assert.ok(gitignore.includes("agentchattr/uploads/"), gitignore)
    assert.ok(gitignore.includes(".zvec-grep/"), gitignore)
    assert.ok(!gitignore.startsWith("\n"), "a fresh .gitignore must not start with blank lines")
  })

  it("appends only the missing .gitignore entries when the managed list grows", async () => {
    const localTmpDir = await makeTmpDir()
    const { execFile } = await import("node:child_process")
    const { promisify } = await import("node:util")
    const exec = promisify(execFile)

    try {
      await exec("git", ["init", localTmpDir])
      // A repo initialized before .zvec-grep/ joined the managed list.
      const legacy = [
        "node_modules/",
        "",
        "# btrain operational state (not source code — do not track)",
        ".btrain/*",
        "!.btrain/project.toml",
        ".claude/collab/",
        "",
        "# agentchattr runtime data (chat logs, uploads, tokens — not source)",
        "agentchattr/data/",
        "agentchattr/.venv/",
        "agentchattr/uploads/",
        "",
      ].join("\n")
      await fs.writeFile(path.join(localTmpDir, ".gitignore"), legacy, "utf8")

      const { code, stderr } = await runBtrain(["init", localTmpDir], localTmpDir)
      assert.equal(code, 0, stderr)

      const gitignore = await fs.readFile(path.join(localTmpDir, ".gitignore"), "utf8")
      const count = (needle) => gitignore.split("\n").filter((line) => line === needle).length
      for (const line of [".btrain/*", "!.btrain/project.toml", ".claude/collab/", "agentchattr/data/",
                          "agentchattr/.venv/", "agentchattr/uploads/", ".zvec-grep/",
                          "# optional zvec-grep workspace index"]) {
        assert.equal(count(line), 1, `${line} should appear exactly once:\n${gitignore}`)
      }
      assert.equal(count("# agentchattr runtime data (chat logs, uploads, tokens — not source)"), 1, gitignore)
      assert.ok(gitignore.startsWith("node_modules/"), "existing content must be preserved")

      // Running init again must be a no-op for .gitignore.
      await runBtrain(["init", localTmpDir], localTmpDir)
      assert.equal(await fs.readFile(path.join(localTmpDir, ".gitignore"), "utf8"), gitignore)
    } finally {
      await rmDir(localTmpDir)
    }
  })

  it("AGENTS.md contains the managed block with CLI-first rule", async () => {
    const content = await fs.readFile(path.join(tmpDir, "AGENTS.md"), "utf8")
    assert.ok(content.includes("<!-- btrain:managed:start -->"), "Missing managed start fence")
    assert.ok(content.includes("<!-- btrain:managed:end -->"), "Missing managed end fence")
    assert.ok(content.includes("Always use CLI commands"), "Missing CLI-first rule")
    assert.ok(content.includes("Run `btrain handoff` before acting"), "Missing handoff identity check rule")
    assert.ok(content.includes("Before editing, do a short pre-flight review"), "Missing pre-flight review rule")
    assert.ok(content.includes("Use the `context-scout` skill"), "Missing risk-based context rule")
  })

  it("HANDOFF_A.md has idle status", async () => {
    const content = await fs.readFile(path.join(tmpDir, ".claude", "collab", "HANDOFF_A.md"), "utf8")
    assert.ok(content.includes("Status: idle"), `Expected idle status in HANDOFF_A.md`)
  })

  it("project.toml has correct structure", async () => {
    const content = await fs.readFile(path.join(tmpDir, ".btrain", "project.toml"), "utf8")
    assert.ok(content.includes("[harness]"), "Missing [harness] section")
    assert.ok(content.includes('active_profile = "default"'), "Missing default harness profile scaffold")
    assert.ok(content.includes("[reviews]"), "Missing [reviews] section")
    assert.ok(content.includes("default_review_mode"), "Missing default_review_mode")
    assert.ok(content.includes("active = []"), "Missing [agents].active scaffold")
    assert.ok(content.includes("[lanes.d]"), "Expected default 4-lane scaffold")
  })

  it("supports core-only init", async () => {
    const localTmpDir = await makeTmpDir()
    const { execFile } = await import("node:child_process")
    const { promisify } = await import("node:util")
    const exec = promisify(execFile)

    try {
      await exec("git", ["init", localTmpDir])
      const { code, stderr, stdout } = await runBtrain(["init", localTmpDir, "--core-only"], localTmpDir)
      assert.equal(code, 0, stderr)
      assert.ok(stdout.includes("bundled skills: skipped (--core-only)"), stdout)
      await assert.doesNotReject(fs.access(path.join(localTmpDir, "AGENTS.md")), "AGENTS.md should exist")
      await assert.rejects(
        fs.access(path.join(localTmpDir, ".claude", "skills", "pre-handoff", "SKILL.md")),
        "bundled skills should be skipped in core-only mode",
      )
      await assert.rejects(
        fs.access(path.join(localTmpDir, ".agents", "skills", "pre-handoff", "SKILL.md")),
        "Codex-facing bundled skills should be skipped in core-only mode",
      )
      await assert.rejects(
        fs.access(path.join(localTmpDir, ".claude", "scripts", "unblocked-context.sh")),
        "Unblocked context helper should be skipped in core-only mode",
      )
      await assert.rejects(
        fs.access(path.join(localTmpDir, ".claude", "scripts", "zvec-context.sh")),
        "zvec-grep context helper should be skipped in core-only mode",
      )
      await assert.rejects(
        fs.access(path.join(localTmpDir, "scripts", "serve-dashboard.js")),
        "dashboard scaffold should be skipped in core-only mode",
      )
      await assert.rejects(
        fs.access(path.join(localTmpDir, "agentchattr", "run.py")),
        "agentchattr scaffold should be skipped in core-only mode",
      )
      const gitignore = await fs.readFile(path.join(localTmpDir, ".gitignore"), "utf8")
      assert.ok(!gitignore.includes("agentchattr/data/"), gitignore)
      assert.ok(!gitignore.includes("agentchattr/.venv/"), gitignore)
      assert.ok(!gitignore.includes("agentchattr/uploads/"), gitignore)
      assert.ok(!gitignore.includes(".zvec-grep/"), gitignore)
    } finally {
      await rmDir(localTmpDir)
    }
  })

  it("re-running init restores missing bundled skill files without overwriting existing skill content", async () => {
    const localTmpDir = await makeTmpDir()
    const { execFile } = await import("node:child_process")
    const { promisify } = await import("node:util")
    const exec = promisify(execFile)

    try {
      await exec("git", ["init", localTmpDir])
      let result = await runBtrain(["init", localTmpDir], localTmpDir)
      assert.equal(result.code, 0, result.stderr)

      const preservedSkillPath = path.join(localTmpDir, ".claude", "skills", "pre-handoff", "SKILL.md")
      const restoredAgentSkillPath = path.join(localTmpDir, ".agents", "skills", "bug-rca", "SKILL.md")
      const restoredAssetPath = path.join(localTmpDir, ".claude", "skills", "tessl__yeet", "agents", "openai.yaml")

      await fs.writeFile(preservedSkillPath, "custom skill text\n", "utf8")
      await fs.rm(restoredAgentSkillPath, { force: true })
      await fs.rm(restoredAssetPath)

      result = await runBtrain(["init", localTmpDir], localTmpDir)
      assert.equal(result.code, 0, result.stderr)

      assert.equal(await fs.readFile(preservedSkillPath, "utf8"), "custom skill text\n")
      await assert.doesNotReject(fs.access(restoredAgentSkillPath), "missing Codex-facing skill should be restored")
      await assert.doesNotReject(fs.access(restoredAssetPath), "missing bundled asset should be restored")
    } finally {
      await rmDir(localTmpDir)
    }
  })

  it("re-running init restores missing dev-tool files without overwriting existing tool content", async () => {
    const localTmpDir = await makeTmpDir()
    const { execFile } = await import("node:child_process")
    const { promisify } = await import("node:util")
    const exec = promisify(execFile)

    try {
      await exec("git", ["init", localTmpDir])
      let result = await runBtrain(["init", localTmpDir], localTmpDir)
      assert.equal(result.code, 0, result.stderr)

      const preservedConfigPath = path.join(localTmpDir, "agentchattr", "config.toml")
      const restoredDashboardPath = path.join(localTmpDir, "scripts", "serve-dashboard.js")
      const restoredAgentAssetPath = path.join(localTmpDir, "agentchattr", "open_chat.html")
      const restoredUnblockedHelperPath = path.join(localTmpDir, ".claude", "scripts", "unblocked-context.sh")
      const restoredZvecHelperPath = path.join(localTmpDir, ".claude", "scripts", "zvec-context.sh")

      await fs.writeFile(preservedConfigPath, "custom agentchattr config\n", "utf8")
      await fs.rm(restoredDashboardPath)
      await fs.rm(restoredAgentAssetPath)
      await fs.rm(restoredUnblockedHelperPath)
      await fs.rm(restoredZvecHelperPath)

      result = await runBtrain(["init", localTmpDir], localTmpDir)
      assert.equal(result.code, 0, result.stderr)

      assert.equal(await fs.readFile(preservedConfigPath, "utf8"), "custom agentchattr config\n")
      await assert.doesNotReject(fs.access(restoredDashboardPath), "missing dashboard file should be restored")
      await assert.doesNotReject(fs.access(restoredAgentAssetPath), "missing agentchattr asset should be restored")
      await assert.doesNotReject(
        fs.access(restoredUnblockedHelperPath),
        "missing Unblocked helper should be restored",
      )
      await assert.doesNotReject(
        fs.access(restoredZvecHelperPath),
        "missing zvec-grep helper should be restored",
      )
    } finally {
      await rmDir(localTmpDir)
    }
  })

  it("forced context-scout sync refreshes the skill and both context helper dependencies", async () => {
    const localTmpDir = await makeTmpDir()
    const sourceHelperPath = path.resolve(".claude/scripts/unblocked-context.sh")
    const sourceZvecHelperPath = path.resolve(".claude/scripts/zvec-context.sh")
    const sourceClaudeSkillPath = path.resolve(".claude/skills/context-scout/SKILL.md")
    const sourceAgentSkillPath = path.resolve(".agents/skills/context-scout/SKILL.md")

    try {
      await runGit(["init", localTmpDir], localTmpDir)
      let result = await runBtrain(["init", localTmpDir], localTmpDir)
      assert.equal(result.code, 0, result.stderr)

      const targetHelperPath = path.join(localTmpDir, ".claude", "scripts", "unblocked-context.sh")
      const targetZvecHelperPath = path.join(localTmpDir, ".claude", "scripts", "zvec-context.sh")
      const targetClaudeSkillPath = path.join(localTmpDir, ".claude", "skills", "context-scout", "SKILL.md")
      const targetAgentSkillPath = path.join(localTmpDir, ".agents", "skills", "context-scout", "SKILL.md")
      await fs.writeFile(targetHelperPath, "stale helper\n", "utf8")
      await fs.writeFile(targetZvecHelperPath, "stale zvec helper\n", "utf8")
      await fs.writeFile(targetClaudeSkillPath, "stale Claude skill\n", "utf8")
      await fs.writeFile(targetAgentSkillPath, "stale Codex skill\n", "utf8")

      result = await runBtrain([
        "sync-skills",
        "--repo",
        localTmpDir,
        "--skill",
        "context-scout",
        "--force",
      ], localTmpDir)
      assert.equal(result.code, 0, result.stderr)
      assert.match(result.stdout, /unblocked-context-helper/)
      assert.match(result.stdout, /zvec-context-helper/)
      assert.equal(await fs.readFile(targetHelperPath, "utf8"), await fs.readFile(sourceHelperPath, "utf8"))
      assert.equal(
        await fs.readFile(targetZvecHelperPath, "utf8"),
        await fs.readFile(sourceZvecHelperPath, "utf8"),
      )
      assert.equal(
        await fs.readFile(targetClaudeSkillPath, "utf8"),
        await fs.readFile(sourceClaudeSkillPath, "utf8"),
      )
      assert.equal(
        await fs.readFile(targetAgentSkillPath, "utf8"),
        await fs.readFile(sourceAgentSkillPath, "utf8"),
      )
    } finally {
      await rmDir(localTmpDir)
    }
  })

  it("bundled skill surfaces target their own agent context and tier budgets", async () => {
    const agentPlan = await fs.readFile(path.resolve(".agents/skills/speckit-plan/SKILL.md"), "utf8")
    const claudePlan = await fs.readFile(path.resolve(".claude/skills/speckit-plan/SKILL.md"), "utf8")
    assert.ok(agentPlan.includes("update-agent-context.sh codex"), "Codex surface must update the Codex context")
    assert.ok(claudePlan.includes("update-agent-context.sh claude"), "Claude surface must update the Claude context")

    for (const surface of [".claude", ".agents"]) {
      const deployDebug = await fs.readFile(path.resolve(`${surface}/skills/deploy-debug/SKILL.md`), "utf8")
      assert.ok(
        deployDebug.includes("--effort low --limit 5"),
        `${surface} deploy-debug targeted pass must use the targeted-tier budget`,
      )
      assert.ok(
        !deployDebug.includes("--effort medium --limit 6"),
        `${surface} deploy-debug must not over-run the targeted tier`,
      )
    }
  })

  it("every bundled skill that declares the targeted tier stays within its budget", async () => {
    for (const surface of [".claude", ".agents"]) {
      const skillsDir = path.resolve(`${surface}/skills`)
      const entries = await fs.readdir(skillsDir)
      for (const name of entries) {
        let content
        try {
          content = await fs.readFile(path.join(skillsDir, name, "SKILL.md"), "utf8")
        } catch {
          continue
        }
        if (content.includes("`targeted` tier")) {
          assert.ok(
            !/--effort (medium|high)/.test(content),
            `${surface}/${name} declares the targeted tier but runs a larger research pass`,
          )
        }
      }
    }
  })

  it("targeted sync installs the context-scout dependency for skills that mandate it", async () => {
    const localTmpDir = await makeTmpDir()

    try {
      await runGit(["init", localTmpDir], localTmpDir)
      let result = await runBtrain(["init", localTmpDir], localTmpDir)
      assert.equal(result.code, 0, result.stderr)

      const claudeScout = path.join(localTmpDir, ".claude", "skills", "context-scout")
      const agentScout = path.join(localTmpDir, ".agents", "skills", "context-scout")
      await fs.rm(claudeScout, { recursive: true, force: true })
      await fs.rm(agentScout, { recursive: true, force: true })

      result = await runBtrain([
        "sync-skills",
        "--repo",
        localTmpDir,
        "--skill",
        "reflect",
        "--force",
      ], localTmpDir)
      assert.equal(result.code, 0, result.stderr)
      await assert.doesNotReject(
        fs.access(path.join(claudeScout, "SKILL.md")),
        "reflect mandates context-scout, so the sync must install the Claude mirror",
      )
      await assert.doesNotReject(
        fs.access(path.join(agentScout, "SKILL.md")),
        "reflect mandates context-scout, so the sync must install the Codex mirror",
      )
    } finally {
      await rmDir(localTmpDir)
    }
  })

  it("targeted forced sync preserves a customized context-scout dependency", async () => {
    const localTmpDir = await makeTmpDir()

    try {
      await runGit(["init", localTmpDir], localTmpDir)
      let result = await runBtrain(["init", localTmpDir], localTmpDir)
      assert.equal(result.code, 0, result.stderr)

      const claudeScout = path.join(localTmpDir, ".claude", "skills", "context-scout", "SKILL.md")
      const agentScout = path.join(localTmpDir, ".agents", "skills", "context-scout", "SKILL.md")
      await fs.writeFile(claudeScout, "# custom Claude scout\n", "utf8")
      await fs.writeFile(agentScout, "# custom Codex scout\n", "utf8")

      result = await runBtrain([
        "sync-skills",
        "--repo",
        localTmpDir,
        "--skill",
        "reflect",
        "--force",
      ], localTmpDir)
      assert.equal(result.code, 0, result.stderr)
      assert.equal(
        await fs.readFile(claudeScout, "utf8"),
        "# custom Claude scout\n",
        "only reflect was selected, so its dependency must be installed when missing, never replaced",
      )
      assert.equal(await fs.readFile(agentScout, "utf8"), "# custom Codex scout\n")
    } finally {
      await rmDir(localTmpDir)
    }
  })

  it("forced sync of a helper-independent skill preserves a customized helper", async () => {
    const localTmpDir = await makeTmpDir()

    try {
      await runGit(["init", localTmpDir], localTmpDir)
      let result = await runBtrain(["init", localTmpDir], localTmpDir)
      assert.equal(result.code, 0, result.stderr)

      const targetHelperPath = path.join(localTmpDir, ".claude", "scripts", "unblocked-context.sh")
      const targetZvecHelperPath = path.join(localTmpDir, ".claude", "scripts", "zvec-context.sh")
      await fs.writeFile(targetHelperPath, "# locally customized helper\n", "utf8")
      await fs.writeFile(targetZvecHelperPath, "# locally customized zvec helper\n", "utf8")

      result = await runBtrain([
        "sync-skills",
        "--repo",
        localTmpDir,
        "--skill",
        "bug-fix",
        "--force",
      ], localTmpDir)
      assert.equal(result.code, 0, result.stderr)
      assert.equal(
        await fs.readFile(targetHelperPath, "utf8"),
        "# locally customized helper\n",
        "bug-fix does not depend on the helper, so --force must not replace it",
      )
      assert.equal(
        await fs.readFile(targetZvecHelperPath, "utf8"),
        "# locally customized zvec helper\n",
        "bug-fix does not depend on the zvec helper, so --force must not replace it",
      )
    } finally {
      await rmDir(localTmpDir)
    }
  })
})

describe("dynamic collaborator bootstrap", () => {
  let tmpDir

  before(async () => {
    tmpDir = await makeTmpDir()
    const { execFile } = await import("node:child_process")
    const { promisify } = await import("node:util")
    const exec = promisify(execFile)
    await exec("git", ["init", tmpDir])
  })

  after(async () => {
    await rmDir(tmpDir)
  })

  it("infers Cursor Agent CLI for floord-app-dev", async () => {
    const floordDir = await makeTmpDir()
    try {
      const { execFile } = await import("node:child_process")
      const { promisify } = await import("node:util")
      const exec = promisify(execFile)
      await exec("git", ["init", floordDir])
      const floordInit = await runBtrain(
        ["init", floordDir, "--agent", "claude", "--agent", "floord-app-dev", "--agent", "cursor-reviewer", "--agent", "web-app-dev", "--core-only"],
        floordDir,
      )
      assert.equal(floordInit.code, 0, floordInit.stderr)
      const floordToml = await fs.readFile(path.join(floordDir, ".btrain", "project.toml"), "utf8")
      assert.ok(floordToml.includes('"floord-app-dev" = "agent -p"'), floordToml)
      assert.ok(floordToml.includes('"cursor-reviewer" = "agent -p"'), floordToml)
      assert.ok(floordToml.includes('"web-app-dev" = "notify"'), floordToml)
    } finally {
      await rmDir(floordDir)
    }
  })

  it("scaffolds 2 lanes per configured collaborator and renders their names into docs", async () => {
    const { code, stderr } = await runBtrain(
      [
        "init",
        tmpDir,
        "--agent",
        "Opus 4.6",
        "--agent",
        "GPT-5 Codex",
        "--agent",
        "Gemini 3.1",
      ],
      tmpDir,
    )

    assert.equal(code, 0, stderr)

    const projectToml = await fs.readFile(path.join(tmpDir, ".btrain", "project.toml"), "utf8")
    assert.ok(
      projectToml.includes('active = ["Opus 4.6", "GPT-5 Codex", "Gemini 3.1"]'),
      projectToml,
    )
    assert.ok(projectToml.includes('"Opus 4.6" = "claude -p"'), projectToml)
    assert.ok(projectToml.includes('"GPT-5 Codex" = "codex"'), projectToml)
    assert.ok(projectToml.includes('"Gemini 3.1" = "gemini"'), projectToml)
    assert.ok(projectToml.includes("[lanes.f]"), projectToml)

    for (const laneId of ["A", "B", "C", "D", "E", "F"]) {
      await assert.doesNotReject(
        fs.access(path.join(tmpDir, ".claude", "collab", `HANDOFF_${laneId}.md`)),
        `HANDOFF_${laneId}.md should exist`,
      )
    }

    const agentsDoc = await fs.readFile(path.join(tmpDir, "AGENTS.md"), "utf8")
    assert.ok(agentsDoc.includes("Active collaborating agents: `Opus 4.6`, `GPT-5 Codex`, `Gemini 3.1`"), agentsDoc)
    assert.ok(agentsDoc.includes("Current lane target: 6 lane(s) (2 per collaborating agent)"), agentsDoc)
    assert.ok(agentsDoc.includes("e.g. `a`, `b`, `c`, `d`, `e`, `f`"), agentsDoc)
  })

  it("uses the configured lanes-per-agent value during init", async () => {
    const localTmpDir = await makeTmpDir()
    const { execFile } = await import("node:child_process")
    const { promisify } = await import("node:util")
    const exec = promisify(execFile)

    try {
      await exec("git", ["init", localTmpDir])

      const { code, stderr } = await runBtrain(
        [
          "init",
          localTmpDir,
          "--agent",
          "GPT-5 Codex",
          "--lanes-per-agent",
          "3",
        ],
        localTmpDir,
      )

      assert.equal(code, 0, stderr)

      const projectToml = await fs.readFile(path.join(localTmpDir, ".btrain", "project.toml"), "utf8")
      assert.ok(projectToml.includes('active = ["GPT-5 Codex"]'), projectToml)
      assert.ok(projectToml.includes('writer_default = "GPT-5 Codex"'), projectToml)
      assert.ok(projectToml.includes('reviewer_default = ""'), projectToml)
      assert.ok(projectToml.includes("per_agent = 3"), projectToml)
      assert.ok(projectToml.includes("[lanes.c]"), projectToml)
      assert.ok(!projectToml.includes("[lanes.d]"), projectToml)

      for (const laneId of ["A", "B", "C"]) {
        await assert.doesNotReject(
          fs.access(path.join(localTmpDir, ".claude", "collab", `HANDOFF_${laneId}.md`)),
          `HANDOFF_${laneId}.md should exist`,
        )
      }

      const agentsDoc = await fs.readFile(path.join(localTmpDir, "AGENTS.md"), "utf8")
      assert.ok(agentsDoc.includes("Current lane target: 3 lane(s) (3 per collaborating agent)"), agentsDoc)
      assert.ok(agentsDoc.includes("Change `[agents].active` or `[lanes].per_agent`"), agentsDoc)
    } finally {
      await rmDir(localTmpDir)
    }
  })
})

describe("dynamic collaborator migration", () => {
  let tmpDir

  before(async () => {
    tmpDir = await makeTmpDir()
    const { execFile } = await import("node:child_process")
    const { promisify } = await import("node:util")
    const exec = promisify(execFile)
    await exec("git", ["init", tmpDir])
    await runBtrain(["init", tmpDir], tmpDir)
  })

  after(async () => {
    await rmDir(tmpDir)
  })

  it("re-running init with --agent updates the active agent list on an existing repo", async () => {
    const { code, stderr } = await runBtrain(
      ["init", tmpDir, "--agent", "GPT-5 Codex", "--agent", "Opus 4.6"],
      tmpDir,
    )
    assert.equal(code, 0, stderr)

    const projectToml = await fs.readFile(path.join(tmpDir, ".btrain", "project.toml"), "utf8")
    assert.ok(projectToml.includes('active = ["GPT-5 Codex", "Opus 4.6"]'), projectToml)
    assert.ok(projectToml.includes('"GPT-5 Codex" = "codex"'), projectToml)
    assert.ok(projectToml.includes('"Opus 4.6" = "claude -p"'), projectToml)
    assert.ok(projectToml.includes('writer_default = "GPT-5 Codex"'), projectToml)
    assert.ok(projectToml.includes('reviewer_default = "Opus 4.6"'), projectToml)

    const agentsDoc = await fs.readFile(path.join(tmpDir, "AGENTS.md"), "utf8")
    assert.ok(agentsDoc.includes("Active collaborating agents: `GPT-5 Codex`, `Opus 4.6`"), agentsDoc)
  })

  it("re-running init with --lanes-per-agent appends missing lane sections and files", async () => {
    const { code, stderr } = await runBtrain(
      ["init", tmpDir, "--agent", "GPT-5 Codex", "--agent", "Opus 4.6", "--lanes-per-agent", "3"],
      tmpDir,
    )
    assert.equal(code, 0, stderr)

    const projectToml = await fs.readFile(path.join(tmpDir, ".btrain", "project.toml"), "utf8")
    assert.ok(projectToml.includes('active = ["GPT-5 Codex", "Opus 4.6"]'), projectToml)
    assert.ok(projectToml.includes("per_agent = 3"), projectToml)
    assert.ok(projectToml.includes("[lanes.e]"), projectToml)
    assert.ok(projectToml.includes("[lanes.f]"), projectToml)

    for (const laneId of ["E", "F"]) {
      await assert.doesNotReject(
        fs.access(path.join(tmpDir, ".claude", "collab", `HANDOFF_${laneId}.md`)),
        `HANDOFF_${laneId}.md should exist`,
      )
    }

    const agentsDoc = await fs.readFile(path.join(tmpDir, "AGENTS.md"), "utf8")
    assert.ok(agentsDoc.includes("Current lane target: 6 lane(s) (3 per collaborating agent)"), agentsDoc)
  })
})

describe("btrain agents commands", () => {
  let tmpDir

  before(async () => {
    tmpDir = await makeTmpDir()
    const { execFile } = await import("node:child_process")
    const { promisify } = await import("node:util")
    const exec = promisify(execFile)
    await exec("git", ["init", tmpDir])
    await runBtrain(["init", tmpDir, "--agent", "GPT-5 Codex", "--lanes-per-agent", "3"], tmpDir)
  })

  after(async () => {
    await rmDir(tmpDir)
  })

  it("agents add appends collaborators and scaffolds newly required lanes", async () => {
    const configPath = path.join(tmpDir, ".btrain", "project.toml")
    const initialConfig = await fs.readFile(configPath, "utf8")
    await fs.writeFile(
      configPath,
      initialConfig.replace('"GPT-5 Codex" = "codex"', '"GPT-5 Codex" = "custom-codex"'),
      "utf8",
    )

    const { code, stderr } = await runBtrain(
      ["agents", "add", "--repo", tmpDir, "--agent", "Opus 4.6"],
      tmpDir,
    )
    assert.equal(code, 0, stderr)

    const projectToml = await fs.readFile(configPath, "utf8")
    assert.ok(projectToml.includes('active = ["GPT-5 Codex", "Opus 4.6"]'), projectToml)
    assert.ok(projectToml.includes('"GPT-5 Codex" = "custom-codex"'), projectToml)
    assert.ok(projectToml.includes('"Opus 4.6" = "claude -p"'), projectToml)
    assert.ok(projectToml.includes("per_agent = 3"), projectToml)
    assert.ok(projectToml.includes("[lanes.f]"), projectToml)

    for (const laneId of ["D", "E", "F"]) {
      await assert.doesNotReject(
        fs.access(path.join(tmpDir, ".claude", "collab", `HANDOFF_${laneId}.md`)),
        `HANDOFF_${laneId}.md should exist`,
      )
    }

    const agentsDoc = await fs.readFile(path.join(tmpDir, "AGENTS.md"), "utf8")
    assert.ok(agentsDoc.includes("Active collaborating agents: `GPT-5 Codex`, `Opus 4.6`"), agentsDoc)
    assert.ok(agentsDoc.includes("Current lane target: 6 lane(s) (3 per collaborating agent)"), agentsDoc)
  })

  it("agents set replaces the active agent list and refreshes docs", async () => {
    const { code, stderr } = await runBtrain(
      ["agents", "set", "--repo", tmpDir, "--agent", "Opus 4.6", "--agent", "Gemini 3.1"],
      tmpDir,
    )
    assert.equal(code, 0, stderr)

    const projectToml = await fs.readFile(path.join(tmpDir, ".btrain", "project.toml"), "utf8")
    assert.ok(projectToml.includes('active = ["Opus 4.6", "Gemini 3.1"]'), projectToml)
    assert.ok(projectToml.includes('"Opus 4.6" = "claude -p"'), projectToml)
    assert.ok(projectToml.includes('"Gemini 3.1" = "gemini"'), projectToml)
    assert.ok(!projectToml.includes('"GPT-5 Codex" ='), projectToml)

    const agentsDoc = await fs.readFile(path.join(tmpDir, "AGENTS.md"), "utf8")
    assert.ok(agentsDoc.includes("Active collaborating agents: `Opus 4.6`, `Gemini 3.1`"), agentsDoc)
    assert.ok(agentsDoc.includes("Current lane target: 6 lane(s) (3 per collaborating agent)"), agentsDoc)
  })
})

describe("installPreCommitHook", () => {
  let tmpDir

  before(async () => {
    tmpDir = await makeTmpDir()
  })

  after(async () => {
    await rmDir(tmpDir)
  })

  it("writes hooks into the common git dir for worktree-style repos", async () => {
    const worktreeGitDir = path.join(tmpDir, ".git-state", "worktree")
    const commonGitDir = path.join(tmpDir, ".git-state", "common")

    await fs.mkdir(worktreeGitDir, { recursive: true })
    await fs.mkdir(commonGitDir, { recursive: true })
    await fs.writeFile(path.join(tmpDir, ".git"), `gitdir: ${worktreeGitDir}\n`, "utf8")
    await fs.writeFile(path.join(worktreeGitDir, "commondir"), "../common\n", "utf8")

    const result = await installGitHooks(tmpDir)
    const preCommitPath = path.join(commonGitDir, "hooks", "pre-commit")
    const prePushPath = path.join(commonGitDir, "hooks", "pre-push")
    const preCommitContent = await fs.readFile(preCommitPath, "utf8")
    const prePushContent = await fs.readFile(prePushPath, "utf8")
    const commitMsg = await fs.readFile(path.join(commonGitDir, "hooks", "commit-msg"), "utf8")
    assert.match(commitMsg, /# btrain:commit-msg-hook/)

    assert.deepStrictEqual(result, {
      preCommit: { installed: true, reason: "created" },
      prePush: { installed: true, reason: "created" },
      commitMsg: { installed: true, reason: "created" },
    })
    assert.ok(preCommitContent.includes("# btrain:pre-commit-hook"), "Expected btrain pre-commit hook marker")
    assert.ok(prePushContent.includes("# btrain:pre-push-hook"), "Expected btrain pre-push hook marker")
    assert.match(
      prePushContent,
      /in-progress\|needs-review\|fix-confirmation\|repair-needed\|pr-review\|ready-to-merge/,
      "pre-push hook should block pushes from pr-review and ready-to-merge so a clear-review SHA isn't invalidated by new commits",
    )
  })
})

// ──────────────────────────────────────────────
// Integration tests: btrain handoff lifecycle
// ──────────────────────────────────────────────

describe("btrain handoff lifecycle", () => {
  let tmpDir

  before(async () => {
    tmpDir = await makeTmpDir()
    const { execFile } = await import("node:child_process")
    const { promisify } = await import("node:util")
    const exec = promisify(execFile)
    await exec("git", ["init", tmpDir])
    await runBtrain(["init", tmpDir, "--agent", "TestBot", "--agent", "ReviewBot"], tmpDir)
    await disableLanes(tmpDir)
  })

  after(async () => {
    await rmDir(tmpDir)
  })

  it("handoff shows idle status after init", async () => {
    const { stdout } = await runBtrain(["handoff", "--repo", tmpDir], tmpDir)
    assert.ok(stdout.includes("status: idle"), `Expected idle status: ${stdout}`)
  })

  it("claim transitions to in-progress", async () => {
    const { stdout } = await runBtrain(
      ["handoff", "claim", "--repo", tmpDir, "--task", "Test task", "--owner", "TestBot", "--reviewer", "ReviewBot"],
      tmpDir,
    )
    assert.ok(stdout.includes("status: in-progress"), `Expected in-progress: ${stdout}`)
    assert.ok(stdout.includes("task: Test task"), `Expected task name: ${stdout}`)
  })

  it("claim initializes a structured delegation packet from the lane task", async () => {
    const { stdout } = await runBtrain(["handoff", "--repo", tmpDir], tmpDir)

    assert.ok(stdout.includes("objective: Test task"), stdout)

    const content = await fs.readFile(path.join(tmpDir, ".claude", "collab", "HANDOFF_A.md"), "utf8")
    assert.ok(content.includes("## Delegation Packet"), content)
    assert.ok(content.includes("Objective:\n\nTest task"), content)
    assert.ok(content.includes("Deliverable:\n\nProduce reviewable changes or artifacts inside the claimed lane scope."), content)
    assert.ok(content.includes("- Leave the lane with concrete, reviewable progress."), content)
    assert.ok(content.includes("Done when:\n\nThe lane is ready for `needs-review` or for a narrower follow-up handoff with explicit remaining gaps."), content)
  })

  it("update writes explicit delegation packet fields and exposes them in status json", async () => {
    const updateResult = await runBtrain(
      [
        "handoff",
        "update",
        "--repo",
        tmpDir,
        "--actor",
        "TestBot",
        "--objective",
        "Implement the structured delegation packet flow end-to-end.",
        "--deliverable",
        "Reviewable core, CLI, docs, and tests for delegation metadata.",
        "--constraint",
        "Do not widen the lock model in this slice.",
        "--constraint",
        "Keep needs-review validation backward-compatible.",
        "--acceptance",
        "Claim/update can write delegation metadata.",
        "--acceptance",
        "status --json exposes the packet.",
        "--budget",
        "One lane-scoped implementation pass plus focused regression tests.",
        "--done-when",
        "The lane carries machine-readable delegation data without breaking existing handoff flows.",
      ],
      tmpDir,
    )

    assert.equal(updateResult.code, 0, updateResult.stderr)

    const handoffResult = await runBtrain(["handoff", "--repo", tmpDir], tmpDir)
    assert.ok(handoffResult.stdout.includes("objective: Implement the structured delegation packet flow end-to-end."), handoffResult.stdout)
    assert.ok(
      handoffResult.stdout.includes("deliverable: Reviewable core, CLI, docs, and tests for delegation metadata."),
      handoffResult.stdout,
    )
    assert.ok(handoffResult.stdout.includes("constraints:"), handoffResult.stdout)
    assert.ok(handoffResult.stdout.includes("  - Do not widen the lock model in this slice."), handoffResult.stdout)
    assert.ok(handoffResult.stdout.includes("  - Keep needs-review validation backward-compatible."), handoffResult.stdout)
    assert.ok(handoffResult.stdout.includes("acceptance:"), handoffResult.stdout)
    assert.ok(
      handoffResult.stdout.includes("  - Claim/update can write delegation metadata."),
      handoffResult.stdout,
    )
    assert.ok(
      handoffResult.stdout.includes("  - status --json exposes the packet."),
      handoffResult.stdout,
    )
    assert.ok(
      handoffResult.stdout.includes(
        "budget: One lane-scoped implementation pass plus focused regression tests.",
      ),
      handoffResult.stdout,
    )
    assert.ok(handoffResult.stdout.includes("done when: The lane carries machine-readable delegation data without breaking existing handoff flows."), handoffResult.stdout)

    const content = await fs.readFile(path.join(tmpDir, ".claude", "collab", "HANDOFF_A.md"), "utf8")
    assert.ok(content.includes("Implement the structured delegation packet flow end-to-end."), content)
    assert.ok(content.includes("Reviewable core, CLI, docs, and tests for delegation metadata."), content)
    assert.ok(content.includes("- Do not widen the lock model in this slice."), content)
    assert.ok(content.includes("- Keep needs-review validation backward-compatible."), content)
    assert.ok(content.includes("- Claim/update can write delegation metadata."), content)
    assert.ok(content.includes("- status --json exposes the packet."), content)
    assert.ok(content.includes("One lane-scoped implementation pass plus focused regression tests."), content)
    assert.ok(content.includes("The lane carries machine-readable delegation data without breaking existing handoff flows."), content)

    const statusResult = await runBtrain(["status", "--repo", tmpDir, "--json"], tmpDir)
    const status = JSON.parse(statusResult.stdout)
    assert.equal(status[0].current.delegationPacket.objective, "Implement the structured delegation packet flow end-to-end.")
    assert.equal(status[0].current.delegationPacket.deliverable, "Reviewable core, CLI, docs, and tests for delegation metadata.")
    assert.deepEqual(status[0].current.delegationPacket.constraints, [
      "Do not widen the lock model in this slice.",
      "Keep needs-review validation backward-compatible.",
    ])
    assert.deepEqual(status[0].current.delegationPacket.acceptance, [
      "Claim/update can write delegation metadata.",
      "status --json exposes the packet.",
    ])
    assert.equal(status[0].current.delegationPacket.budget, "One lane-scoped implementation pass plus focused regression tests.")
    assert.equal(status[0].current.delegationPacket.doneWhen, "The lane carries machine-readable delegation data without breaking existing handoff flows.")
  })

  it("preserves all lines of multiline packet paragraph fields in handoff output", async () => {
    await runBtrain(
      [
        "handoff",
        "update",
        "--repo",
        tmpDir,
        "--objective",
        "Ship the delegation protocol.\nEnsure backward compatibility with existing handoff flows.",
        "--deliverable",
        "Updated core, CLI, and tests.\nRegression coverage for multiline fields.",
        "--budget",
        "One lane-scoped pass.\nNo cross-lane changes.",
        "--done-when",
        "All paragraph fields render in full.\nNo content is truncated.",
        "--actor",
        "TestBot",
      ],
      tmpDir,
    )

    const handoffResult = await runBtrain(["handoff", "--repo", tmpDir], tmpDir)
    assert.ok(
      handoffResult.stdout.includes(
        "objective: Ship the delegation protocol. Ensure backward compatibility with existing handoff flows.",
      ),
      `Expected full multiline objective: ${handoffResult.stdout}`,
    )
    assert.ok(
      handoffResult.stdout.includes(
        "deliverable: Updated core, CLI, and tests. Regression coverage for multiline fields.",
      ),
      `Expected full multiline deliverable: ${handoffResult.stdout}`,
    )
    assert.ok(
      handoffResult.stdout.includes("budget: One lane-scoped pass. No cross-lane changes."),
      `Expected full multiline budget: ${handoffResult.stdout}`,
    )
    assert.ok(
      handoffResult.stdout.includes(
        "done when: All paragraph fields render in full. No content is truncated.",
      ),
      `Expected full multiline done-when: ${handoffResult.stdout}`,
    )
  })

  it("rejects needs-review while reviewer context is still placeholder-only", async () => {
    const { code, stderr } = await runBtrain(
      ["handoff", "update", "--repo", tmpDir, "--status", "needs-review", "--actor", "TestBot"],
      tmpDir,
    )

    assert.notEqual(code, 0)
    assert.match(stderr, /Cannot enter `needs-review`/)
  })

  it("update transitions to needs-review when reviewer context is complete", async () => {
    const { stdout, code, stderr } = await runBtrain(
      buildNeedsReviewArgs(tmpDir, { actor: "TestBot" }),
      tmpDir,
    )

    assert.equal(code, 0, stderr)
    assert.ok(stdout.includes("status: needs-review"), `Expected needs-review: ${stdout}`)
    assert.ok(stdout.includes("peer reviewer: ReviewBot"), `Expected peer reviewer to stay on the peer: ${stdout}`)
  })

  it("update fills structured reviewer context fields", async () => {
    await runBtrain(
      ["handoff", "claim", "--repo", tmpDir, "--task", "Structured handoff", "--owner", "TestBot", "--reviewer", "ReviewBot"],
      tmpDir,
    )

    const { stdout } = await runBtrain(
      [
        "handoff",
        "update",
        "--repo",
        tmpDir,
        "--status",
        "needs-review",
        "--actor",
        "TestBot",
        "--base",
        "feat/structured-handoff",
        "--preflight",
        "--changed",
        "src/engine/synthesizer.ts — align reviewer context parsing",
        "--changed",
        "README.md — document structured reviewer context flags",
        "--verification",
        "node --test test/core.test.mjs",
        "--verification",
        "git diff --check",
        "--gap",
        "Did not re-run end-to-end browser validation",
        "--why",
        "The public CLI needs to fill the same structured handoff fields that the docs require.",
        "--review-ask",
        "Verify the placeholder review asks are replaced",
        "--review-ask",
        "Confirm the Base field is written to Current",
      ],
      tmpDir,
    )

    assert.ok(stdout.includes("status: needs-review"), stdout)

    const content = await fs.readFile(path.join(tmpDir, ".claude", "collab", "HANDOFF_A.md"), "utf8")
    assert.ok(content.includes("Base: feat/structured-handoff"), content)
    assert.ok(content.includes("- [x] Checked locked files, nearby diff, and likely risk areas before editing"), content)
    assert.ok(content.includes("- src/engine/synthesizer.ts — align reviewer context parsing"), content)
    assert.ok(content.includes("- README.md — document structured reviewer context flags"), content)
    assert.ok(content.includes("- node --test test/core.test.mjs"), content)
    assert.ok(content.includes("- git diff --check"), content)
    assert.ok(content.includes("- Did not re-run end-to-end browser validation"), content)
    assert.ok(content.includes("The public CLI needs to fill the same structured handoff fields that the docs require."), content)
    assert.ok(content.includes("- Verify the placeholder review asks are replaced"), content)
    assert.ok(content.includes("- Confirm the Base field is written to Current"), content)
    assert.ok(!content.includes("Fill this in before handoff"), content)
  })

  it("request-changes transitions to changes-requested and records reason metadata", async () => {
    const { stdout, code, stderr } = await runBtrain(
      [
        "handoff",
        "request-changes",
        "--repo",
        tmpDir,
        "--summary",
        "Need one more verification pass before approval.",
        "--reason-code",
        "missing-verification",
        "--reason-tag",
        "smoke-check",
        "--reason-tag",
        "tests",
        "--actor",
        "ReviewBot",
      ],
      tmpDir,
    )

    assert.equal(code, 0, stderr)
    assert.ok(stdout.includes("status: changes-requested"), stdout)
    assert.ok(stdout.includes("Changes requested by ReviewBot."), stdout)
    assert.ok(stdout.includes("reason code: missing-verification"), stdout)
    assert.ok(stdout.includes("reason tags: smoke-check, tests"), stdout)

    const content = await fs.readFile(path.join(tmpDir, ".claude", "collab", "HANDOFF_A.md"), "utf8")
    assert.ok(content.includes("Status: changes-requested"), content)
    assert.ok(content.includes("Primary Reason Code: missing-verification"), content)
    assert.ok(content.includes("Reason Tags: smoke-check, tests"), content)
    assert.ok(content.includes("Need one more verification pass before approval."), content)
  })

  it("writer can re-handoff after changes-requested", async () => {
    const { stdout, code, stderr } = await runBtrain(
      buildNeedsReviewArgs(tmpDir, { actor: "TestBot" }),
      tmpDir,
    )

    assert.equal(code, 0, stderr)
    assert.ok(stdout.includes("status: needs-review"), stdout)
    assert.ok(stdout.includes("Waiting on peer review from ReviewBot."), stdout)

    const content = await fs.readFile(path.join(tmpDir, ".claude", "collab", "HANDOFF_A.md"), "utf8")
    assert.ok(!content.includes("Primary Reason Code:"), content)
    assert.ok(!content.includes("Reason Tags:"), content)
  })

  it("request-changes requires a reason code", async () => {
    const { code, stderr } = await runBtrain(
      [
        "handoff",
        "request-changes",
        "--repo",
        tmpDir,
        "--summary",
        "Need one more verification pass before approval.",
        "--actor",
        "ReviewBot",
      ],
      tmpDir,
    )

    assert.notEqual(code, 0)
    assert.match(stderr, /requires a reason code/)
  })

  it("resolve transitions to resolved", async () => {
    const { stdout } = await runBtrain(
      ["handoff", "resolve", "--repo", tmpDir, "--summary", "All good", "--actor", "ReviewBot"],
      tmpDir,
    )
    assert.ok(stdout.includes("status: resolved"), `Expected resolved: ${stdout}`)
  })

  it("handoff guidance no longer mentions editing HANDOFF.md directly", async () => {
    const { stdout } = await runBtrain(["handoff", "--repo", tmpDir], tmpDir)
    assert.ok(!stdout.includes("edit HANDOFF.md directly"), `Guidance should not contain 'edit HANDOFF.md directly': ${stdout}`)
  })
})

describe("reviewer authority enforcement", () => {
  for (const { prFlowEnabled, target, actor, clearReviewer } of [
    { prFlowEnabled: false, target: "resolved", actor: "TestBot", clearReviewer: false },
    { prFlowEnabled: true, target: "ready-for-pr", actor: "TestBot", clearReviewer: false },
    { prFlowEnabled: true, target: "ready-for-pr", actor: "", clearReviewer: true },
  ]) {
    const attemptedBy = clearReviewer ? "an unassigned reviewer" : "the owner"
    it(`rejects under L8 when ${attemptedBy} approves needs-review -> ${target}`, async () => {
      const repoDir = await makeTmpDir()
      try {
        const { execFile } = await import("node:child_process")
        const { promisify } = await import("node:util")
        const exec = promisify(execFile)
        await exec("git", ["init", repoDir])
        await configureGitIdentity(repoDir)
        await runBtrain(["init", repoDir], repoDir)
        if (prFlowEnabled) await enablePrFlow(repoDir)
        await fs.writeFile(path.join(repoDir, "README.md"), "# test\n", "utf8")
        await runGit(["add", "."], repoDir)
        await runGit(["commit", "-m", "initial"], repoDir)
        await runBtrain(
          [
            "handoff", "claim", "--repo", repoDir, "--lane", "a",
            "--task", "Reviewer diagnostic", "--owner", "TestBot",
            "--reviewer", "ReviewBot", "--files", "README.md",
          ],
          repoDir,
        )
        await fs.appendFile(path.join(repoDir, "README.md"), "\nchange\n", "utf8")
        const needsReview = await runBtrain(
          buildNeedsReviewArgs(repoDir, { actor: "TestBot", lane: "a" }),
          repoDir,
        )
        assert.equal(needsReview.code, 0, needsReview.stderr)
        if (clearReviewer) {
          const handoffPath = path.join(repoDir, ".claude", "collab", "HANDOFF_A.md")
          const handoff = await fs.readFile(handoffPath, "utf8")
          await fs.writeFile(handoffPath, handoff.replace(/^Peer Reviewer:.*$/m, "Peer Reviewer: "), "utf8")
        }

        const ownerApproval = await runBtrain(
          [
            "handoff", "resolve", "--repo", repoDir, "--lane", "a",
            "--summary", "The owner must not approve their own work.",
            ...(actor ? ["--actor", actor] : []),
          ],
          repoDir,
        )
        assert.notEqual(ownerApproval.code, 0)
        assert.match(ownerApproval.stderr, /L8, enforced/)
        const events = await readJsonLines(path.join(repoDir, ".btrain", "events", "lane-a.jsonl"))
        assert.equal(events.at(-1)?.after?.status, "needs-review")
      } finally {
        await rmDir(repoDir)
      }
    })
  }

  it("rejects under L8 when an unconfigured actor matches the recorded reviewer", async () => {
    const repoDir = await makeTmpDir()
    try {
      await runGit(["init"], repoDir)
      await configureGitIdentity(repoDir)
      await runBtrain(["init", repoDir, "--agent", "WriterBot", "--agent", "ReviewBot"], repoDir)
      await enablePrFlow(repoDir)
      await fs.writeFile(path.join(repoDir, "README.md"), "# test\n", "utf8")
      await runGit(["add", "."], repoDir)
      await runGit(["commit", "-m", "initial"], repoDir)
      const claim = await runBtrain(
        [
          "handoff", "claim", "--repo", repoDir, "--lane", "a",
          "--task", "Unconfigured reviewer advisory", "--owner", "WriterBot",
          "--reviewer", "Intruder", "--files", "README.md",
        ],
        repoDir,
      )
      assert.equal(claim.code, 0, claim.stderr)
      await fs.appendFile(path.join(repoDir, "README.md"), "\nchange\n", "utf8")
      const needsReview = await runBtrain(
        buildNeedsReviewArgs(repoDir, { actor: "WriterBot", lane: "a", reviewer: "Intruder" }),
        repoDir,
      )
      assert.equal(needsReview.code, 0, needsReview.stderr)

      const approval = await runBtrain(
        [
          "handoff", "resolve", "--repo", repoDir, "--lane", "a",
          "--summary", "Unconfigured reviewer must remain advisory.", "--actor", "Intruder",
        ],
        repoDir,
      )

      assert.notEqual(approval.code, 0)
      assert.match(approval.stderr, /L8, enforced/)
      const events = await readJsonLines(path.join(repoDir, ".btrain", "events", "lane-a.jsonl"))
      assert.equal(events.at(-1)?.after?.status, "needs-review")
    } finally {
      await rmDir(repoDir)
    }
  })
})

describe("btrain PR flow handoff lifecycle", () => {
  let tmpDir

  before(async () => {
    tmpDir = await makeTmpDir()
    const { execFile } = await import("node:child_process")
    const { promisify } = await import("node:util")
    const exec = promisify(execFile)
    await exec("git", ["init", tmpDir])
    await configureGitIdentity(tmpDir)
    await runBtrain(["init", tmpDir, "--agent", "TestBot", "--agent", "ReviewBot"], tmpDir)
    await enablePrFlow(tmpDir)
    await fs.writeFile(path.join(tmpDir, "README.md"), "# test\n", "utf8")
    await runGit(["add", "."], tmpDir)
    await runGit(["commit", "-m", "initial"], tmpDir)
  })

  after(async () => {
    await rmDir(tmpDir)
  })

  it("local handoff resolve advances to ready-for-pr and keeps lane locks when PR flow is enabled", async () => {
    await runBtrain(
      [
        "handoff",
        "claim",
        "--repo",
        tmpDir,
        "--lane",
        "a",
        "--task",
        "PR flow work",
        "--owner",
        "TestBot",
        "--reviewer",
        "ReviewBot",
        "--files",
        "README.md",
      ],
      tmpDir,
    )
    await fs.appendFile(path.join(tmpDir, "README.md"), "\nPR flow change\n", "utf8")

    const needsReview = await runBtrain(buildNeedsReviewArgs(tmpDir, { actor: "TestBot", lane: "a" }), tmpDir)
    assert.equal(needsReview.code, 0, needsReview.stderr)

    // Only a verdict can advance this request. A direct status write must
    // leave the original review and its locks intact for the real reviewer.
    const before = await readLaneEvents(tmpDir, "a")
    const locksPath = path.join(tmpDir, ".btrain", "locks.json")
    const held = await fs.readFile(locksPath, "utf8")
    for (const actor of ["TestBot", "ReviewBot", "UnconfiguredBot"]) {
      const denied = await runBtrain(
        ["handoff", "update", "--repo", tmpDir, "--lane", "a", "--status", "ready-for-pr", "--actor", actor],
        tmpDir,
        { BTRAIN_AGENT: actor },
      )
      assert.notEqual(denied.code, 0, actor)
      assert.match(denied.stderr, /L4, enforced/, actor)
      assert.deepEqual(await readLaneEvents(tmpDir, "a"), before, actor)
      assert.equal(await fs.readFile(locksPath, "utf8"), held, actor)
    }

    const pickup = await runBtrain(["handoff", "--repo", tmpDir, "--lane", "a"], tmpDir, { BTRAIN_AGENT: "ReviewBot" })
    assert.equal(pickup.code, 0, pickup.stderr)
    const resolved = await runBtrain(
      [
        "handoff",
        "resolve",
        "--repo",
        tmpDir,
        "--lane",
        "a",
        "--summary",
        "Local review approved.",
        "--actor",
        "ReviewBot",
      ],
      tmpDir,
    )

    assert.equal(resolved.code, 0, resolved.stderr)
    assert.ok(resolved.stdout.includes("status: ready-for-pr"), resolved.stdout)
    assert.ok(resolved.stdout.includes("Local peer review is approved"), resolved.stdout)

    const locks = JSON.parse(await fs.readFile(path.join(tmpDir, ".btrain", "locks.json"), "utf8"))
    assert.ok(locks.locks.some((lock) => lock.lane === "a" && lock.path === "README.md"), JSON.stringify(locks))
  })

  it("rejects btrain pr create when the lane has not been locally approved", async () => {
    await fs.writeFile(path.join(tmpDir, "bypass.md"), "# bypass\n", "utf8")
    const claim = await runBtrain(
      [
        "handoff",
        "claim",
        "--repo",
        tmpDir,
        "--lane",
        "b",
        "--task",
        "Bypass attempt",
        "--owner",
        "TestBot",
        "--reviewer",
        "ReviewBot",
        "--files",
        "bypass.md",
      ],
      tmpDir,
    )
    assert.equal(claim.code, 0, claim.stderr)

    const created = await runBtrain(
      ["pr", "create", "--repo", tmpDir, "--lane", "b", "--base", "main", "--no-push"],
      tmpDir,
    )

    assert.notEqual(created.code, 0, created.stdout)
    assert.match(created.stderr, /requires lane b to be in `ready-for-pr`/)
    assert.match(created.stderr, /Current status: `in-progress`/)
  })

  it("btrain loop dispatches the lane owner from ready-for-pr", async () => {
    const ownerScript = path.join(tmpDir, "claude")
    await writeExecutable(
      ownerScript,
      `#!/usr/bin/env node
const fs = require("node:fs")
const path = require("node:path")
fs.writeFileSync(path.join(process.cwd(), "ready-for-pr-loop.txt"), "owner ran for ready-for-pr", "utf8")
const handoffPath = ".claude/collab/HANDOFF_A.md"
const content = fs.readFileSync(handoffPath, "utf8")
const updated = content.replace("Status: ready-for-pr", "Status: resolved")
fs.writeFileSync(handoffPath, updated)
console.log("ready-for-pr owner ran")
`,
    )

    await setRunnerConfig(tmpDir, [`"TestBot" = "${ownerScript}"`, '"ReviewBot" = "notify"'])

    const { stdout, code } = await runBtrain(
      ["loop", "--repo", tmpDir, "--lane", "a", "--dry-run", "--poll-interval", "0.05"],
      tmpDir,
    )

    assert.equal(code, 0, stdout)
    assert.match(stdout, /selected agent:\s+TestBot/)
    assert.match(stdout, /reason: handoff status is ready-for-pr/)
    assert.match(stdout, /dispatch TestBot:/)
    assert.match(stdout, /Bash\(rtk btrain pr \*\)/)
    assert.match(stdout, /Bash\(rtk git push \*\)/)
    assert.doesNotMatch(stdout, /Bash\(rtk gh pr merge \*\)/)
  })

  it("only exposes Claude merge tools once the lane is ready-to-merge", async () => {
    await seedLegacyPrLink(tmpDir, "a", "22")
    // `btrain pr poll --apply` is the only route to ready-to-merge and it
    // needs GitHub, so the lane snapshot is seeded instead.
    await seedLaneStatus(tmpDir, "a", "ready-to-merge")

    const { stdout, code } = await runBtrain(
      ["loop", "--repo", tmpDir, "--lane", "a", "--dry-run", "--poll-interval", "0.05"],
      tmpDir,
    )

    assert.equal(code, 0, stdout)
    assert.match(stdout, /reason: handoff status is ready-to-merge/)
    assert.match(stdout, /Bash\(rtk gh pr merge \*\)/)
  })

  it("rejects a direct --final during the PR phase; plain resolve releases", async () => {
    // spec 002 v1.1.2: --final is the merge path (pr poll --apply), not a
    // review bypass. A direct --final from a PR-flow status is rejected.
    const rejected = await runBtrain(
      [
        "handoff",
        "resolve",
        "--repo",
        tmpDir,
        "--lane",
        "a",
        "--summary",
        "PR merged.",
        "--actor",
        "TestBot",
        "--final",
      ],
      tmpDir,
    )
    assert.notEqual(rejected.code, 0, rejected.stdout)
    assert.ok(rejected.stderr.includes("merge path"), rejected.stderr)

    const resolved = await runBtrain(
      ["handoff", "resolve", "--repo", tmpDir, "--lane", "a", "--summary", "Superseded.", "--actor", "TestBot"],
      tmpDir,
    )
    assert.equal(resolved.code, 0, resolved.stderr)
    assert.ok(resolved.stdout.includes("status: resolved"), resolved.stdout)

    const locks = JSON.parse(await fs.readFile(path.join(tmpDir, ".btrain", "locks.json"), "utf8"))
    assert.ok(!locks.locks.some((lock) => lock.lane === "a"), JSON.stringify(locks))
  })
})

describe("btrain workflow history", () => {
  it("writes structured workflow events for lane transitions", async () => {
    const tmpDir = await makeTmpDir()
    const { execFile } = await import("node:child_process")
    const { promisify } = await import("node:util")
    const exec = promisify(execFile)

    try {
      await exec("git", ["init", tmpDir])
      await runBtrain(["init", tmpDir, "--agent", "WriterBot", "--agent", "ReviewerBot"], tmpDir)
      await fs.mkdir(path.join(tmpDir, "src"), { recursive: true })

      let result = await runBtrain(
        [
          "handoff",
          "claim",
          "--repo",
          tmpDir,
          "--lane",
          "a",
          "--task",
          "Track workflow events",
          "--owner",
          "WriterBot",
          "--reviewer",
          "ReviewerBot",
          "--files",
          "src/feature-a.ts",
        ],
        tmpDir,
      )
      assert.equal(result.code, 0, result.stderr)

      await fs.writeFile(path.join(tmpDir, "src", "feature-a.ts"), "export const featureA = true\n", "utf8")

      result = await runBtrain(
        [
          "handoff",
          "update",
          "--repo",
          tmpDir,
          "--lane",
          "a",
          "--status",
          "needs-review",
          "--actor",
          "WriterBot",
          "--base",
          "HEAD",
          "--preflight",
          "--changed",
          "src/feature-a.ts - add workflow event coverage",
          "--verification",
          "npx tsx --test test/core.test.mjs",
          "--gap",
          "Did not rerun manual smoke validation",
          "--why",
          "Need a reviewable diff for workflow event coverage.",
          "--review-ask",
          "Confirm lane events are written in order.",
        ],
        tmpDir,
      )
      assert.equal(result.code, 0, result.stderr)

      result = await runBtrain(
        [
          "handoff",
          "request-changes",
          "--repo",
          tmpDir,
          "--lane",
          "a",
          "--summary",
          "Need a clearer verification trail.",
          "--reason-code",
          "missing-verification",
          "--actor",
          "ReviewerBot",
        ],
        tmpDir,
      )
      assert.equal(result.code, 0, result.stderr)

      result = await runBtrain(
        [
          "handoff",
          "update",
          "--repo",
          tmpDir,
          "--lane",
          "a",
          "--status",
          "in-progress",
          "--actor",
          "WriterBot",
        ],
        tmpDir,
      )
      assert.equal(result.code, 0, result.stderr)

      await fs.writeFile(path.join(tmpDir, "src", "feature-a.ts"), "export const featureA = 'updated'\n", "utf8")

      result = await runBtrain(
        [
          "handoff",
          "update",
          "--repo",
          tmpDir,
          "--lane",
          "a",
          "--status",
          "needs-review",
          "--actor",
          "WriterBot",
          "--base",
          "HEAD",
          "--preflight",
          "--changed",
          "src/feature-a.ts - clarify verification trail",
          "--verification",
          "npx tsx --test test/core.test.mjs",
          "--gap",
          "Did not rerun manual smoke validation",
          "--why",
          "Need reviewer approval after the follow-up pass.",
          "--review-ask",
          "Confirm the request-changes loop is preserved in history.",
        ],
        tmpDir,
      )
      assert.equal(result.code, 0, result.stderr)

      result = await runBtrain(
        ["handoff", "resolve", "--repo", tmpDir, "--lane", "a", "--summary", "Approved", "--actor", "ReviewerBot"],
        tmpDir,
      )
      assert.equal(result.code, 0, result.stderr)

      const events = await readJsonLines(path.join(tmpDir, ".btrain", "events", "lane-a.jsonl"))
      assert.deepStrictEqual(
        events.map((event) => event.type),
        ["claim", "update", "request-changes", "update", "update", "resolve"],
      )
      assert.ok(events.every((event) => event.laneId === "a"))
      assert.equal(events[0].actor, "WriterBot")
      assert.equal(events[2].actor, "ReviewerBot")
      assert.equal(events.at(-1)?.after?.status, "resolved")
    } finally {
      await rmDir(tmpDir)
    }
  })

  it("keeps only the newest warm handoffs and archives the rest under .btrain", async () => {
    const tmpDir = await makeTmpDir()
    const { execFile } = await import("node:child_process")
    const { promisify } = await import("node:util")
    const exec = promisify(execFile)

    try {
      await exec("git", ["init", tmpDir])
      await runBtrain(["init", tmpDir], tmpDir)
      await fs.mkdir(path.join(tmpDir, "src"), { recursive: true })

      for (let index = 1; index <= 5; index += 1) {
        const claimResult = await runBtrain(
          [
            "handoff",
            "claim",
            "--repo",
            tmpDir,
            "--lane",
            "a",
            "--task",
            `History ${index}`,
            "--owner",
            "WriterBot",
            "--reviewer",
            "ReviewerBot",
            "--files",
            "src/history-a.ts",
          ],
          tmpDir,
        )
        assert.equal(claimResult.code, 0, claimResult.stderr)

        await fs.writeFile(path.join(tmpDir, "src", "history-a.ts"), `export const historyValue = ${index}\n`, "utf8")

        const resolveResult = await runBtrain(
          [
            "handoff",
            "resolve",
            "--repo",
            tmpDir,
            "--lane",
            "a",
            "--summary",
            `Resolved ${index}`,
            "--actor",
            "ReviewerBot",
          ],
          tmpDir,
        )
        assert.equal(resolveResult.code, 0, resolveResult.stderr)
      }

      const handoffPath = path.join(tmpDir, ".claude", "collab", "HANDOFF_A.md")
      const archivePath = path.join(tmpDir, ".btrain", "history", "lane-a.md")
      const handoffContent = await fs.readFile(handoffPath, "utf8")
      const warmEntries = [...handoffContent.matchAll(/^- \d{4}-\d{2}-\d{2}\b/gm)]

      assert.equal(warmEntries.length, 3)
      assert.ok(handoffContent.includes("History 5"), handoffContent)
      assert.ok(handoffContent.includes("History 4"), handoffContent)
      assert.ok(handoffContent.includes("History 3"), handoffContent)
      assert.ok(!handoffContent.includes("History 2"), handoffContent)

      const archiveContent = await fs.readFile(archivePath, "utf8")
      assert.ok(archiveContent.includes("History 1"), archiveContent)
      assert.ok(archiveContent.includes("History 2"), archiveContent)

      let events = await readJsonLines(path.join(tmpDir, ".btrain", "events", "lane-a.jsonl"))
      assert.ok(events.some((event) => event.type === "history-compact"), events.map((event) => event.type).join(", "))

      const cleanupResult = await runBtrain(["hcleanup", "--repo", tmpDir, "--keep", "1"], tmpDir)
      assert.equal(cleanupResult.code, 0, cleanupResult.stderr)
      assert.ok(cleanupResult.stdout.includes("archived:"), cleanupResult.stdout)

      const compactedContent = await fs.readFile(handoffPath, "utf8")
      const compactedWarmEntries = [...compactedContent.matchAll(/^- \d{4}-\d{2}-\d{2}\b/gm)]
      assert.equal(compactedWarmEntries.length, 1)
      assert.ok(compactedContent.includes("History 5"), compactedContent)

      const expandedArchive = await fs.readFile(archivePath, "utf8")
      assert.ok(expandedArchive.includes("History 3"), expandedArchive)
      assert.ok(expandedArchive.includes("History 4"), expandedArchive)

      events = await readJsonLines(path.join(tmpDir, ".btrain", "events", "lane-a.jsonl"))
      assert.ok(
        events.some((event) => event.type === "history-compact" && event.actor === "btrain hcleanup"),
        events.map((event) => `${event.type}:${event.actor}`).join(", "),
      )
    } finally {
      await rmDir(tmpDir)
    }
  })

  it("prefers the newest lane state snapshot from workflow events when the handoff file is stale", async () => {
    const tmpDir = await makeTmpDir()
    const { execFile } = await import("node:child_process")
    const { promisify } = await import("node:util")
    const exec = promisify(execFile)

    try {
      await exec("git", ["init", tmpDir])
      await runBtrain(["init", tmpDir], tmpDir)
      await fs.mkdir(path.join(tmpDir, "src"), { recursive: true })

      let result = await runBtrain(
        [
          "handoff",
          "claim",
          "--repo",
          tmpDir,
          "--lane",
          "a",
          "--task",
          "Fresh workflow state",
          "--owner",
          "WriterBot",
          "--reviewer",
          "ReviewerBot",
          "--files",
          "src/fresh.ts",
        ],
        tmpDir,
      )
      assert.equal(result.code, 0, result.stderr)

      await fs.writeFile(path.join(tmpDir, "src", "fresh.ts"), "export const fresh = true\n", "utf8")

      result = await runBtrain(
        [
          "handoff",
          "resolve",
          "--repo",
          tmpDir,
          "--lane",
          "a",
          "--summary",
          "Fresh workflow summary",
          "--actor",
          "ReviewerBot",
        ],
        tmpDir,
      )
      assert.equal(result.code, 0, result.stderr)

      const handoffPath = path.join(tmpDir, ".claude", "collab", "HANDOFF_A.md")
      const handoffContent = await fs.readFile(handoffPath, "utf8")
      const staleCurrentSection = [
        "## Current",
        "",
        "Task: Stale branch copy",
        "Owner: WriterBot",
        "Reviewer: ReviewerBot",
        "Status: resolved",
        "Review Mode: manual",
        "Locked Files: (none)",
        "Next Action: Stale branch summary",
        "Base:",
        "Last Updated: WriterBot 2025-01-01T00:00:00.000Z",
        "Lane: a",
        "",
      ].join("\n")
      await fs.writeFile(handoffPath, replaceCurrentSection(handoffContent, staleCurrentSection), "utf8")

      const brief = await runBtrain(["handoff", "--repo", tmpDir], tmpDir)
      assert.match(brief.stdout, /1 resolved/)
      assert.doesNotMatch(brief.stdout, /Stale branch summary/)
      const handoffResult = await runBtrain(["handoff", "--repo", tmpDir, "--all"], tmpDir)
      assert.equal(handoffResult.code, 0, handoffResult.stderr)
      assert.ok(handoffResult.stdout.includes("task: Fresh workflow state"), handoffResult.stdout)
      assert.ok(handoffResult.stdout.includes("Fresh workflow summary"), handoffResult.stdout)
      assert.ok(!handoffResult.stdout.includes("Stale branch summary"), handoffResult.stdout)

      const statusResult = await runBtrain(["status", "--repo", tmpDir, "--all"], tmpDir)
      assert.equal(statusResult.code, 0, statusResult.stderr)
      assert.ok(statusResult.stdout.includes("lane a: resolved — Fresh workflow state"), statusResult.stdout)
      assert.ok(!statusResult.stdout.includes("2025-01-01T00:00:00.000Z"), statusResult.stdout)
      assert.ok(!statusResult.stdout.includes("Stale branch summary"), statusResult.stdout)
    } finally {
      await rmDir(tmpDir)
    }
  })
})

describe("audited overrides", () => {
  it("allows a human-confirmed needs-review override to bypass the reviewable-diff guard once", async () => {
    const tmpDir = await makeTmpDir()
    const { execFile } = await import("node:child_process")
    const { promisify } = await import("node:util")
    const exec = promisify(execFile)

    try {
      await exec("git", ["init", tmpDir])
      await configureGitIdentity(tmpDir)
      await exec("git", ["-C", tmpDir, "commit", "--allow-empty", "-m", "initial"])
      await runBtrain(["init", tmpDir], tmpDir)

      let result = await runBtrain(
        [
          "handoff",
          "claim",
          "--repo",
          tmpDir,
          "--lane",
          "a",
          "--task",
          "Override review guard",
          "--owner",
          "WriterBot",
          "--reviewer",
          "ReviewerBot",
          "--files",
          "src/override-a.ts",
        ],
        tmpDir,
      )
      assert.equal(result.code, 0, result.stderr)

      result = await runBtrain(
        [
          ...buildNeedsReviewArgs(tmpDir, {
            actor: "WriterBot",
            base: "HEAD",
            changed: ["src/override-a.ts - no diff present yet"],
            verification: ["npx tsx --test test/core.test.mjs"],
            gap: ["No file diff exists; this is an override path."],
            why: ["Need an emergency reviewer checkpoint despite the empty diff."],
            reviewAsk: ["Confirm the override is recorded and the lane still moves to review."],
          }),
          "--lane",
          "a",
        ],
        tmpDir,
      )
      assert.notEqual(result.code, 0)
      assert.match(result.stderr, /reviewable diff in locked files/)

      const grantResult = await runBtrain(
        [
          "override",
          "grant",
          "--repo",
          tmpDir,
          "--action",
          "needs-review",
          "--lane",
          "a",
          "--requested-by",
          "WriterBot",
          "--confirmed-by",
          "HumanOperator",
          "--reason",
          "Emergency review checkpoint before any file diff exists.",
        ],
        tmpDir,
      )
      assert.equal(grantResult.code, 0, grantResult.stderr)
      const overrideIdMatch = grantResult.stdout.match(/override granted: (\S+)/)
      assert.ok(overrideIdMatch, grantResult.stdout)
      const overrideId = overrideIdMatch[1]

      result = await runBtrain(
        [
          ...buildNeedsReviewArgs(tmpDir, {
            actor: "WriterBot",
            base: "HEAD",
            changed: ["src/override-a.ts - no diff present yet"],
            verification: ["npx tsx --test test/core.test.mjs"],
            gap: ["No file diff exists; this is an override path."],
            why: ["Need an emergency reviewer checkpoint despite the empty diff."],
            reviewAsk: ["Confirm the override is recorded and the lane still moves to review."],
          }),
          "--lane",
          "a",
          "--override-id",
          overrideId,
        ],
        tmpDir,
      )
      assert.equal(result.code, 0, result.stderr)
      assert.ok(result.stdout.includes("status: needs-review"), result.stdout)

      const overrideList = await runBtrain(["override", "list", "--repo", tmpDir], tmpDir)
      assert.equal(overrideList.code, 0, overrideList.stderr)
      assert.ok(overrideList.stdout.includes("No active overrides."), overrideList.stdout)

      const events = await readJsonLines(path.join(tmpDir, ".btrain", "events", "lane-a.jsonl"))
      assert.ok(events.some((event) => event.type === "override-granted"), events.map((event) => event.type).join(", "))
      assert.ok(events.some((event) => event.type === "override-consumed"), events.map((event) => event.type).join(", "))
    } finally {
      await rmDir(tmpDir)
    }
  })
})

describe("btrain handoff reviewer intelligence", () => {
  let tmpDir

  before(async () => {
    tmpDir = await makeTmpDir()
    const { execFile } = await import("node:child_process")
    const { promisify } = await import("node:util")
    const exec = promisify(execFile)
    await exec("git", ["init", tmpDir])
    await runBtrain(
      ["init", tmpDir, "--agent", "OwnerBot", "--agent", "ReviewBot", "--agent", "BackupBot"],
      tmpDir,
    )
    await disableLanes(tmpDir)
  })

  after(async () => {
    await rmDir(tmpDir)
  })

  it("keeps needs-review pointed at a peer even if --reviewer matches the actor", async () => {
    await runBtrain(
      ["handoff", "claim", "--repo", tmpDir, "--task", "Peer review", "--owner", "OwnerBot", "--reviewer", "ReviewBot"],
      tmpDir,
    )

    const { stdout, code, stderr } = await runBtrain(
      buildNeedsReviewArgs(tmpDir, { actor: "OwnerBot", reviewer: "OwnerBot" }),
      tmpDir,
    )

    assert.equal(code, 0, stderr)
    assert.ok(stdout.includes("status: needs-review"), stdout)
    assert.ok(stdout.includes("peer reviewer: ReviewBot"), stdout)
  })

  it("supports --reviewer any-other during claim", async () => {
    const { stdout, code, stderr } = await runBtrain(
      ["handoff", "claim", "--repo", tmpDir, "--task", "Auto peer", "--owner", "OwnerBot", "--reviewer", "any-other"],
      tmpDir,
    )

    assert.equal(code, 0, stderr)
    assert.ok(stdout.includes("peer reviewer: ReviewBot"), stdout)
  })

  it("snaps claim reviewer to a peer when it matches the owner", async () => {
    const { stdout, code, stderr } = await runBtrain(
      ["handoff", "claim", "--repo", tmpDir, "--task", "Same owner reviewer", "--owner", "OwnerBot", "--reviewer", "OwnerBot"],
      tmpDir,
    )

    assert.equal(code, 0, stderr)
    assert.ok(stdout.includes("peer reviewer: ReviewBot"), stdout)
  })

  it("accepts --reviewer any-other during needs-review updates", async () => {
    await runBtrain(
      ["handoff", "claim", "--repo", tmpDir, "--task", "Any other update", "--owner", "OwnerBot", "--reviewer", "BackupBot"],
      tmpDir,
    )

    const { stdout, code, stderr } = await runBtrain(
      buildNeedsReviewArgs(tmpDir, { actor: "OwnerBot", reviewer: "any-other" }),
      tmpDir,
    )

    assert.equal(code, 0, stderr)
    assert.ok(stdout.includes("peer reviewer: BackupBot"), stdout)
  })

  it("errors when any-other cannot resolve to a peer", async () => {
    const localTmpDir = await makeTmpDir()
    const { execFile } = await import("node:child_process")
    const { promisify } = await import("node:util")
    const exec = promisify(execFile)

    try {
      await exec("git", ["init", localTmpDir])
      await runBtrain(["init", localTmpDir, "--agent", "SoloBot"], localTmpDir)
      await disableLanes(localTmpDir)

      const result = await runBtrain(
        ["handoff", "claim", "--repo", localTmpDir, "--task", "No peer", "--owner", "SoloBot", "--reviewer", "any-other"],
        localTmpDir,
      )

      assert.notEqual(result.code, 0)
      assert.ok(
        result.stderr.includes('Could not infer a reviewer different from "SoloBot"'),
        result.stderr,
      )
    } finally {
      await rmDir(localTmpDir)
    }
  })

  it("does not treat stale runner mappings as active reviewer candidates", async () => {
    const localTmpDir = await makeTmpDir()
    const { execFile } = await import("node:child_process")
    const { promisify } = await import("node:util")
    const exec = promisify(execFile)

    try {
      await exec("git", ["init", localTmpDir])
      await runBtrain(["init", localTmpDir, "--agent", "SoloBot"], localTmpDir)
      await disableLanes(localTmpDir)
      await setRunnerConfig(localTmpDir, [
        '"SoloBot" = "solo-runner"',
        '"RemovedBot" = "removed-runner"',
      ])

      const result = await runBtrain(
        ["handoff", "claim", "--repo", localTmpDir, "--task", "Ignore stale runner", "--owner", "SoloBot", "--reviewer", "any-other"],
        localTmpDir,
      )

      assert.notEqual(result.code, 0)
      assert.ok(
        result.stderr.includes('Could not infer a reviewer different from "SoloBot"'),
        result.stderr,
      )
    } finally {
      await rmDir(localTmpDir)
    }
  })
})

describe("btrain handoff agent verification", () => {
  let tmpDir

  before(async () => {
    tmpDir = await makeTmpDir()
    const { execFile } = await import("node:child_process")
    const { promisify } = await import("node:util")
    const exec = promisify(execFile)
    await exec("git", ["init", tmpDir])
    await runBtrain(["init", tmpDir], tmpDir)
    await disableLanes(tmpDir)
    await setRunnerConfig(tmpDir, ['"GPT-5 Codex" = "codex"', '"Opus 4.6" = "claude"'])
  })

  after(async () => {
    await rmDir(tmpDir)
  })

  it("shows the detected agent during handoff checks", async () => {
    await runBtrain(
      ["handoff", "claim", "--repo", tmpDir, "--task", "Verified handoff", "--owner", "GPT-5 Codex", "--reviewer", "Opus 4.6"],
      tmpDir,
      { BTRAIN_AGENT: "GPT-5 Codex" },
    )

    const { stdout, code, stderr } = await runBtrain(
      ["handoff", "--repo", tmpDir],
      tmpDir,
      { BTRAIN_AGENT: "GPT-5 Codex" },
    )

    assert.equal(code, 0, stderr)
    assert.ok(stdout.includes("agent check: GPT-5 Codex"), stdout)
  })

  it("auto-detects the actor and rejects mismatched --actor values", async () => {
    let result = await runBtrain(
      buildNeedsReviewArgs(tmpDir),
      tmpDir,
      { BTRAIN_AGENT: "GPT-5 Codex" },
    )

    assert.equal(result.code, 0, result.stderr)
    assert.ok(result.stdout.includes("peer reviewer: Opus 4.6"), result.stdout)

    result = await runBtrain(
      ["handoff", "update", "--repo", tmpDir, "--status", "in-progress", "--actor", "Opus 4.6"],
      tmpDir,
      { BTRAIN_AGENT: "GPT-5 Codex" },
    )

    assert.notEqual(result.code, 0)
    assert.ok(result.stderr.includes('does not match the detected agent "GPT-5 Codex"'), result.stderr)
  })
})

describe("extended handoff statuses", () => {
  let tmpDir

  before(async () => {
    tmpDir = await makeTmpDir()
    const { execFile } = await import("node:child_process")
    const { promisify } = await import("node:util")
    const exec = promisify(execFile)
    await exec("git", ["init", tmpDir])
    await runBtrain(["init", tmpDir], tmpDir)
    await disableLanes(tmpDir)
    await runBtrain(
      ["handoff", "claim", "--repo", tmpDir, "--task", "Repair flow", "--owner", "WriterBot", "--reviewer", "ReviewerBot"],
      tmpDir,
    )
  })

  after(async () => {
    await rmDir(tmpDir)
  })

  it("repair-needed requires a reason code on transition", async () => {
    const { code, stderr } = await runBtrain(
      [
        "handoff",
        "update",
        "--repo",
        tmpDir,
        "--status",
        "repair-needed",
        "--actor",
        "WriterBot",
      ],
      tmpDir,
    )

    assert.notEqual(code, 0)
    assert.match(stderr, /requires a reason code/)
  })

  it("supports repair-needed guidance", async () => {
    const { stdout, code, stderr } = await runBtrain(
      [
        "handoff",
        "update",
        "--repo",
        tmpDir,
        "--status",
        "repair-needed",
        "--reason-code",
        "invalid-handoff",
        "--reason-tag",
        "placeholder-context",
        "--actor",
        "WriterBot",
      ],
      tmpDir,
    )

    assert.equal(code, 0, stderr)
    assert.ok(stdout.includes("status: repair-needed"), stdout)
    assert.ok(stdout.includes("Workflow repair needed before normal work can resume."), stdout)
    assert.ok(stdout.includes("reason code: invalid-handoff"), stdout)
    assert.ok(stdout.includes("reason tags: placeholder-context"), stdout)

    const content = await fs.readFile(path.join(tmpDir, ".claude", "collab", "HANDOFF_A.md"), "utf8")
    assert.ok(content.includes("Primary Reason Code: invalid-handoff"), content)
    assert.ok(content.includes("Reason Tags: placeholder-context"), content)
  })
})

describe("repair-needed routing", () => {
  let tmpDir

  before(async () => {
    tmpDir = await makeTmpDir()
    const { execFile } = await import("node:child_process")
    const { promisify } = await import("node:util")
    const exec = promisify(execFile)
    await exec("git", ["init", tmpDir])
    await runBtrain(["init", tmpDir], tmpDir)
    await disableLanes(tmpDir)
    await runBtrain(
      ["handoff", "claim", "--repo", tmpDir, "--task", "Repair routing", "--owner", "WriterBot", "--reviewer", "ReviewerBot"],
      tmpDir,
    )
    const handoffResult = await runBtrain(buildNeedsReviewArgs(tmpDir, { actor: "WriterBot" }), tmpDir)
    assert.equal(handoffResult.code, 0, handoffResult.stderr)
  })

  after(async () => {
    await rmDir(tmpDir)
  })

  it("routes repair-needed back to the last canonical workflow actor and escalates after one retry", async () => {
    let result = await runBtrain(
      buildRepairNeededArgs(tmpDir, {
        actor: "ReviewerBot",
        reasonCode: "invalid-handoff",
        reasonTags: ["placeholder-context"],
      }),
      tmpDir,
    )

    assert.equal(result.code, 0, result.stderr)
    assert.ok(result.stdout.includes("status: repair-needed"), result.stdout)
    assert.ok(result.stdout.includes("repair owner: WriterBot"), result.stdout)
    assert.ok(result.stdout.includes("repair attempts: 1"), result.stdout)
    assert.ok(!result.stdout.includes("repair escalation:"), result.stdout)

    let statusResult = await runBtrain(["status", "--repo", tmpDir], tmpDir)
    assert.ok(statusResult.stdout.includes("repair owner: WriterBot"), statusResult.stdout)
    assert.ok(statusResult.stdout.includes("repair attempts: 1"), statusResult.stdout)

    let doctorResult = await runBtrain(["doctor", "--repo", tmpDir], tmpDir)
    assert.ok(doctorResult.stdout.includes("assigned to WriterBot"), doctorResult.stdout)

    const handoffPath = path.join(tmpDir, ".claude", "collab", "HANDOFF_A.md")
    let handoffContent = await fs.readFile(handoffPath, "utf8")
    assert.ok(handoffContent.includes("Repair Owner: WriterBot"), handoffContent)
    assert.ok(handoffContent.includes("Repair Attempts: 1"), handoffContent)
    assert.ok(!handoffContent.includes("Repair Escalation:"), handoffContent)

    // Legacy fixture with the original owner but no recorded repair owner.
    await fs.writeFile(handoffPath, handoffContent.replace(/^Repair Owner: WriterBot\n/m, ""))
    const update = (actor, status) => runBtrain(
      ["handoff", "update", "--repo", tmpDir, "--status", status, "--actor", actor], tmpDir)
    const premature = await update("WriterBot", "in-progress")
    assert.notEqual(premature.code, 0)
    assert.match(premature.stderr, /No repair owner is recorded/)
    assert.notEqual((await update("Outsider", "repair-needed")).code, 0)
    const restored = await update("WriterBot", "repair-needed")
    assert.equal(restored.code, 0, restored.stderr)
    assert.match(restored.stdout, /status: repair-needed/)
    assert.match(restored.stdout, /repair owner: WriterBot/)
    assert.match(restored.stdout, /repair attempts: 1/)

    result = await runBtrain(
      ["handoff", "update", "--repo", tmpDir, "--status", "in-progress", "--actor", "WriterBot"],
      tmpDir,
    )
    assert.equal(result.code, 0, result.stderr)
    assert.ok(!result.stdout.includes("repair owner:"), result.stdout)

    handoffContent = await fs.readFile(handoffPath, "utf8")
    assert.ok(!handoffContent.includes("Repair Owner:"), handoffContent)
    assert.ok(!handoffContent.includes("Repair Escalation:"), handoffContent)
    assert.ok(!handoffContent.includes("Repair Attempts:"), handoffContent)

    result = await runBtrain(buildNeedsReviewArgs(tmpDir, { actor: "WriterBot" }), tmpDir)
    assert.equal(result.code, 0, result.stderr)

    result = await runBtrain(
      buildRepairNeededArgs(tmpDir, {
        actor: "ReviewerBot",
        reasonCode: "invalid-handoff",
      }),
      tmpDir,
    )
    assert.equal(result.code, 0, result.stderr)
    assert.ok(result.stdout.includes("repair owner: WriterBot"), result.stdout)
    assert.ok(result.stdout.includes("repair attempts: 2"), result.stdout)
    assert.ok(result.stdout.includes("repair escalation: human"), result.stdout)
    assert.ok(result.stdout.includes("Human escalation required"), result.stdout)

    statusResult = await runBtrain(["status", "--repo", tmpDir], tmpDir)
    assert.ok(statusResult.stdout.includes("repair escalation: human"), statusResult.stdout)

    doctorResult = await runBtrain(["doctor", "--repo", tmpDir], tmpDir)
    assert.ok(doctorResult.stdout.includes("requires human escalation"), doctorResult.stdout)
  })
})

// ──────────────────────────────────────────────
// Integration tests: btrain doctor
// ──────────────────────────────────────────────

// ──────────────────────────────────────────────
// Spec 016 WS3: FR-29 repair decisions, advisory stage, self-repair audit
// ──────────────────────────────────────────────

async function setActiveAgents(tmpDir, agents) {
  const tomlPath = path.join(tmpDir, ".btrain", "project.toml")
  const toml = await fs.readFile(tomlPath, "utf8")
  const rendered = `active = [${agents.map((name) => `"${name}"`).join(", ")}]`
  await fs.writeFile(tomlPath, toml.replace(/^active = \[.*\]$/m, rendered), "utf8")
}

async function readLaneEvents(tmpDir, laneId) {
  const eventsPath = path.join(tmpDir, ".btrain", "events", `lane-${laneId}.jsonl`)
  const content = await fs.readFile(eventsPath, "utf8")
  return content.split("\n").filter(Boolean).map((line) => JSON.parse(line))
}

function lastEventOfType(events, type) {
  return [...events].reverse().find((event) => event.type === type)
}

function laneNeedsReviewArgs(tmpDir, lane, actor) {
  return [
    ...buildNeedsReviewArgs(tmpDir, { actor, lane, base: "main" }),
    "--no-diff",
    "--no-dispatch",
  ]
}

describe("spec 016 WS3: repair decisions and the FR-5 advisory stage", () => {
  let tmpDir

  before(async () => {
    tmpDir = await makeTmpDir()
    const { execFile } = await import("node:child_process")
    const { promisify } = await import("node:util")
    const exec = promisify(execFile)
    await exec("git", ["init", tmpDir])
    await runBtrain(["init", tmpDir], tmpDir)
    await enableLanes(tmpDir)
    await setActiveAgents(tmpDir, ["writer", "reviewer"])
    const claim = await runBtrain(
      ["handoff", "claim", "--repo", tmpDir, "--lane", "a", "--task", "WS3 lane a", "--owner", "writer", "--reviewer", "reviewer", "--files", "src/"],
      tmpDir,
    )
    assert.equal(claim.code, 0, claim.stderr)
  })

  after(async () => {
    await rmDir(tmpDir)
  })

  it("refuses an in-progress handoff from the reviewer and keeps the assigned peer", async () => {
    const result = await runBtrain(laneNeedsReviewArgs(tmpDir, "a", "reviewer"), tmpDir)
    assert.notEqual(result.code, 0)
    assert.match(result.stderr, /spec 015 L3, enforced/)
    const beforeApproval = await readLaneEvents(tmpDir, "a")
    assert.equal(lastEventOfType(beforeApproval, "update"), undefined)
    const owner = await runBtrain(laneNeedsReviewArgs(tmpDir, "a", "writer"), tmpDir)
    assert.equal(owner.code, 0, owner.stderr)
    assert.match(owner.stdout, /peer reviewer: reviewer/)
    assert.match(owner.stdout, /active agent: writer/)
  })

  it("records self-repair-audit only when the owner declares repair on their own lane (Q7)", async () => {
    const changes = await runBtrain(
      ["handoff", "request-changes", "--repo", tmpDir, "--lane", "a", "--actor", "reviewer", "--reason-code", "spec-mismatch", "--summary", "findings"],
      tmpDir,
    )
    assert.equal(changes.code, 0, changes.stderr)

    const ownerDeclares = await runBtrain(buildRepairNeededArgs(tmpDir, { lane: "a", actor: "writer" }), tmpDir)
    assert.equal(ownerDeclares.code, 0, ownerDeclares.stderr)
    assert.doesNotMatch(ownerDeclares.stdout, /transition-advisory/)
    let events = await readLaneEvents(tmpDir, "a")
    let update = lastEventOfType(events, "update")
    assert.equal(update.details["self-repair-audit"], true)
    assert.equal(update.details["transition-advisory"], undefined)

    // The reviewer requested changes immediately before repair (FR-7).
    assert.match(ownerDeclares.stdout, /repair owner: reviewer/)
    const refused = await runBtrain(
      ["handoff", "update", "--repo", tmpDir, "--lane", "a", "--status", "in-progress", "--actor", "writer"],
      tmpDir,
    )
    assert.notEqual(refused.code, 0)
    assert.match(refused.stderr, /Ask the recorded repair owner \(reviewer\)/)
    assert.match(refused.stderr, /handoff update.*--status in-progress/)
    assert.doesNotMatch(refused.stderr, /Ask the owner to update|guardian|override/i)
    assert.deepEqual(await readLaneEvents(tmpDir, "a"), events)
    const cleared = await runBtrain(
      ["handoff", "update", "--repo", tmpDir, "--lane", "a", "--status", "in-progress", "--actor", "reviewer"],
      tmpDir,
    )
    assert.equal(cleared.code, 0, cleared.stderr)

    const reviewerDeclares = await runBtrain(buildRepairNeededArgs(tmpDir, { lane: "a", actor: "reviewer" }), tmpDir)
    assert.equal(reviewerDeclares.code, 0, reviewerDeclares.stderr)
    assert.match(reviewerDeclares.stdout, /repair escalation: human/)
    events = await readLaneEvents(tmpDir, "a")
    update = lastEventOfType(events, "update")
    assert.equal(update.details["self-repair-audit"], undefined)
  })

  it("rejects a disposition before the FR-18 escalation and on a lane that is not in repair", async () => {
    const claim = await runBtrain(
      ["handoff", "claim", "--repo", tmpDir, "--lane", "b", "--task", "WS3 lane b", "--owner", "writer", "--reviewer", "reviewer", "--files", "docs/"],
      tmpDir,
    )
    assert.equal(claim.code, 0, claim.stderr)

    const notInRepair = await runBtrain(
      ["repair", "dispose", "--repo", tmpDir, "--lane", "b", "--confirmed-by", "brian", "--reason", "too early"],
      tmpDir,
    )
    assert.notEqual(notInRepair.code, 0)
    assert.match(notInRepair.stderr, /is `in-progress`, not `repair-needed`/)

    const firstRepair = await runBtrain(buildRepairNeededArgs(tmpDir, { lane: "b", actor: "reviewer", reasonCode: "lock-mismatch" }), tmpDir)
    assert.equal(firstRepair.code, 0, firstRepair.stderr)
    const beforeEscalation = await runBtrain(
      ["repair", "dispose", "--repo", tmpDir, "--lane", "b", "--confirmed-by", "brian", "--reason", "too early"],
      tmpDir,
    )
    assert.notEqual(beforeEscalation.code, 0)
    assert.match(beforeEscalation.stderr, /has not reached the FR-18 escalation/)
    assert.match(beforeEscalation.stderr, /--action repair-resolve --lane b/)

    const missingHuman = await runBtrain(
      ["repair", "dispose", "--repo", tmpDir, "--lane", "b", "--reason", "no human"],
      tmpDir,
    )
    assert.notEqual(missingHuman.code, 0)
    assert.match(missingHuman.stderr, /requires --confirmed-by/)
  })

  it("rejects an escalated repair closure until a human disposition is recorded", async () => {
    const cleared = await runBtrain(
      ["handoff", "update", "--repo", tmpDir, "--lane", "b", "--status", "in-progress", "--actor", "writer"],
      tmpDir,
    )
    assert.equal(cleared.code, 0, cleared.stderr)
    const secondRepair = await runBtrain(buildRepairNeededArgs(tmpDir, { lane: "b", actor: "reviewer", reasonCode: "lock-mismatch" }), tmpDir)
    assert.equal(secondRepair.code, 0, secondRepair.stderr)
    assert.match(secondRepair.stdout, /repair escalation: human/)

    const before = await readLaneEvents(tmpDir, "b")
    const close = () => runBtrain(
      ["handoff", "resolve", "--repo", tmpDir, "--lane", "b", "--summary", "abandoned", "--actor", "writer"],
      tmpDir,
    )
    const denied = await close()
    assert.notEqual(denied.code, 0)
    assert.match(denied.stderr, /L7, enforced/)
    assert.deepEqual(await readLaneEvents(tmpDir, "b"), before)
    const dispose = await runBtrain(
      ["repair", "dispose", "--repo", tmpDir, "--lane", "b", "--confirmed-by", "fixture-human", "--reason", "end fixture", "--actor", "writer"],
      tmpDir,
    )
    assert.equal(dispose.code, 0, dispose.stderr)
    const resolved = await close()
    assert.equal(resolved.code, 0, resolved.stderr)
  })

  it("records the human disposition once and lets a lane agent resolve on row 15 without an advisory", async () => {
    const dispose = await runBtrain(
      ["repair", "dispose", "--repo", tmpDir, "--lane", "a", "--confirmed-by", "brian", "--reason", "systemic lock problem", "--actor", "writer"],
      tmpDir,
    )
    assert.equal(dispose.code, 0, dispose.stderr)
    assert.match(dispose.stdout, /repair disposition recorded for lane a: terminate/)
    assert.match(dispose.stdout, /confirmed by: brian/)
    let events = await readLaneEvents(tmpDir, "a")
    const disposition = lastEventOfType(events, "repair-disposition")
    assert.equal(disposition.laneId, "a")
    assert.equal(disposition.details.confirmedBy, "brian")
    assert.equal(disposition.details.disposition, "terminate")
    assert.equal(disposition.details.reason, "systemic lock problem")

    const duplicate = await runBtrain(
      ["repair", "dispose", "--repo", tmpDir, "--lane", "a", "--confirmed-by", "brian", "--reason", "again"],
      tmpDir,
    )
    assert.notEqual(duplicate.code, 0)
    assert.match(duplicate.stderr, /already carries a disposition/)

    const resolve = await runBtrain(
      ["handoff", "resolve", "--repo", tmpDir, "--lane", "a", "--summary", "terminated by disposition", "--actor", "writer"],
      tmpDir,
    )
    assert.equal(resolve.code, 0, resolve.stderr)
    assert.doesNotMatch(resolve.stdout, /transition-advisory/)
    assert.match(resolve.stdout, /status: resolved/)
    events = await readLaneEvents(tmpDir, "a")
    const resolved = lastEventOfType(events, "resolve")
    assert.equal(resolved.details.repairDisposition, true)
    assert.equal(resolved.details["transition-advisory"], undefined)
    const locks = await runBtrain(["locks", "--repo", tmpDir], tmpDir)
    assert.doesNotMatch(locks.stdout, /lane a:/)
  })

  it("consumes a repair-resolve override as the second FR-29 exit (Q3)", async () => {
    const claim = await runBtrain(
      ["handoff", "claim", "--repo", tmpDir, "--lane", "b", "--task", "WS3 override", "--owner", "writer", "--reviewer", "reviewer", "--files", "docs/"],
      tmpDir,
    )
    assert.equal(claim.code, 0, claim.stderr)
    const repair = await runBtrain(buildRepairNeededArgs(tmpDir, { lane: "b", actor: "reviewer", reasonCode: "state-conflict" }), tmpDir)
    assert.equal(repair.code, 0, repair.stderr)

    const grant = await runBtrain(
      ["override", "grant", "--repo", tmpDir, "--action", "repair-resolve", "--lane", "b", "--requested-by", "writer", "--confirmed-by", "brian", "--reason", "abandon the lane"],
      tmpDir,
    )
    assert.equal(grant.code, 0, grant.stderr)
    const overrideId = grant.stdout.match(/override granted: (\S+)/)[1]

    const resolve = await runBtrain(
      ["handoff", "resolve", "--repo", tmpDir, "--lane", "b", "--summary", "via override", "--actor", "reviewer"],
      tmpDir,
    )
    assert.equal(resolve.code, 0, resolve.stderr)
    assert.doesNotMatch(resolve.stdout, /transition-advisory/)
    assert.match(resolve.stdout, /status: resolved/)
    const events = await readLaneEvents(tmpDir, "b")
    const resolved = lastEventOfType(events, "resolve")
    assert.equal(resolved.details.overrideId, overrideId)
    assert.ok(lastEventOfType(events, "override-consumed"))
    const list = await runBtrain(["override", "list", "--repo", tmpDir], tmpDir)
    assert.match(list.stdout, /No active overrides/)
  })
})

describe("spec 016 WS3: L4 repair advisories, Q6 fix text, and finding 8", () => {
  let tmpDir

  before(async () => {
    tmpDir = await makeTmpDir()
    const { execFile } = await import("node:child_process")
    const { promisify } = await import("node:util")
    const exec = promisify(execFile)
    await exec("git", ["init", tmpDir])
    await runBtrain(["init", tmpDir], tmpDir)
    await enableLanes(tmpDir)
    await setActiveAgents(tmpDir, ["writer"])
    const claim = await runBtrain(
      ["handoff", "claim", "--repo", tmpDir, "--lane", "a", "--task", "WS3 lone agent", "--owner", "writer", "--reviewer", "reviewer", "--files", "src/"],
      tmpDir,
    )
    assert.equal(claim.code, 0, claim.stderr)
  })

  after(async () => {
    await rmDir(tmpDir)
  })

  it("stages the L4 advisory for a repair entry by an unconfigured actor and names the lone agent (Q6)", async () => {
    const result = await runBtrain(buildRepairNeededArgs(tmpDir, { lane: "a", actor: "ghost" }), tmpDir)
    assert.equal(result.code, 0, result.stderr)
    assert.match(result.stdout, /warning: transition-advisory L4: `repair-needed` entry from `in-progress` by `ghost`/)
    assert.match(result.stdout, /Fix: export BTRAIN_AGENT=writer\./)
    const events = await readLaneEvents(tmpDir, "a")
    assert.equal(lastEventOfType(events, "update").details["transition-advisory"], "L4")
  })

  it("requires repair clearance before requesting review (FR-29)", async () => {
    const before = await readLaneEvents(tmpDir, "a")
    const result = await runBtrain(laneNeedsReviewArgs(tmpDir, "a", "writer"), tmpDir)
    assert.notEqual(result.code, 0)
    assert.match(result.stderr, /repair owner/)
    assert.deepEqual(await readLaneEvents(tmpDir, "a"), before)
  })

  it("reports a missing lane handoff file as a BtrainError, never a raw ENOENT (finding 8)", async () => {
    await fs.rm(path.join(tmpDir, ".claude", "collab", "HANDOFF_B.md"))
    const update = await runBtrain(
      ["handoff", "update", "--repo", tmpDir, "--lane", "b", "--status", "in-progress", "--actor", "writer"],
      tmpDir,
    )
    assert.notEqual(update.code, 0)
    assert.match(update.stderr, /Lane b handoff file is missing/)
    assert.doesNotMatch(update.stderr, /ENOENT/)
    const resolve = await runBtrain(
      ["handoff", "resolve", "--repo", tmpDir, "--lane", "b", "--summary", "x", "--actor", "writer"],
      tmpDir,
    )
    assert.notEqual(resolve.code, 0)
    assert.match(resolve.stderr, /Lane b handoff file is missing/)
    assert.doesNotMatch(resolve.stderr, /ENOENT/)
    const dispose = await runBtrain(
      ["repair", "dispose", "--repo", tmpDir, "--lane", "b", "--confirmed-by", "brian", "--reason", "x"],
      tmpDir,
    )
    assert.notEqual(dispose.code, 0)
    assert.match(dispose.stderr, /Lane b handoff file is missing/)
  })
})

describe("spec 016 WS4: designated rows and the remaining advisory legacy rows", () => {
  let tmpDir

  before(async () => {
    tmpDir = await makeTmpDir()
    const { execFile } = await import("node:child_process")
    const { promisify } = await import("node:util")
    const exec = promisify(execFile)
    await exec("git", ["init", tmpDir])
    await configureGitIdentity(tmpDir)
    await runBtrain(["init", tmpDir], tmpDir)
    await enableLanes(tmpDir)
    await enablePrFlow(tmpDir)
    await setActiveAgents(tmpDir, ["writer", "reviewer", "third"])
  })

  after(async () => {
    await rmDir(tmpDir)
  })

  it("rejects resolving an idle lane now that L2 is enforced (spec 002 resolve authority)", async () => {
    // Until 2026-10-13 this resolve was accepted with a `transition-advisory:
    // L2` record (spec 015 FR-5 window). test/handoff-idle-lane.test.mjs
    // covers the full idle-lane retirement; this keeps the CLI-level witness.
    const result = await runBtrain(
      ["handoff", "resolve", "--repo", tmpDir, "--lane", "b", "--summary", "nothing here", "--actor", "writer"],
      tmpDir,
    )
    assert.equal(result.code, 1)
    assert.match(result.stderr, /is idle/)
    assert.match(result.stderr, /spec 015 L2/)
    assert.doesNotMatch(result.stdout + result.stderr, /transition-advisory L2/)
    const status = await runBtrain(["handoff", "--repo", tmpDir, "--lane", "b"], tmpDir)
    assert.match(status.stdout, /status: idle/)
  })

  it("scopes the FR-18 repair budget to the current task (Q4)", async () => {
    const claim = await runBtrain(
      ["handoff", "claim", "--repo", tmpDir, "--lane", "a", "--task", "WS4 budget", "--owner", "writer", "--reviewer", "reviewer", "--files", "src/"],
      tmpDir,
    )
    assert.equal(claim.code, 0, claim.stderr)
    let repair = await runBtrain(buildRepairNeededArgs(tmpDir, { lane: "a", actor: "reviewer", reasonCode: "lock-mismatch" }), tmpDir)
    assert.equal(repair.code, 0, repair.stderr)
    assert.match(repair.stdout, /repair attempts: 1/)
    const cleared = await runBtrain(["handoff", "update", "--repo", tmpDir, "--lane", "a", "--status", "in-progress", "--actor", "writer"], tmpDir)
    assert.equal(cleared.code, 0, cleared.stderr)
    repair = await runBtrain(buildRepairNeededArgs(tmpDir, { lane: "a", actor: "reviewer", reasonCode: "lock-mismatch" }), tmpDir)
    assert.equal(repair.code, 0, repair.stderr)
    assert.match(repair.stdout, /repair attempts: 2/)
    assert.match(repair.stdout, /repair escalation: human/)

    const grant = await runBtrain(
      ["override", "grant", "--repo", tmpDir, "--action", "repair-resolve", "--lane", "a", "--requested-by", "writer", "--confirmed-by", "brian", "--reason", "abandon"],
      tmpDir,
    )
    assert.equal(grant.code, 0, grant.stderr)
    const resolve = await runBtrain(["handoff", "resolve", "--repo", tmpDir, "--lane", "a", "--summary", "abandoned", "--actor", "writer"], tmpDir)
    assert.equal(resolve.code, 0, resolve.stderr)

    const reclaim = await runBtrain(
      ["handoff", "claim", "--repo", tmpDir, "--lane", "a", "--task", "WS4 budget, second task", "--owner", "writer", "--reviewer", "reviewer", "--files", "src/"],
      tmpDir,
    )
    assert.equal(reclaim.code, 0, reclaim.stderr)
    repair = await runBtrain(buildRepairNeededArgs(tmpDir, { lane: "a", actor: "reviewer", reasonCode: "lock-mismatch" }), tmpDir)
    assert.equal(repair.code, 0, repair.stderr)
    assert.match(repair.stdout, /repair attempts: 1/)
    assert.doesNotMatch(repair.stdout, /repair escalation: human/)
    const events = await readLaneEvents(tmpDir, "a")
    const repairEntries = events.filter((event) => event.type === "update" && event.after?.status === "repair-needed")
    assert.equal(repairEntries.length, 3, "earlier repair events stay in the log for audit")
  })

  it("refuses a non-lane-agent abandon under L11 and designates the lane-agent abandon (row 6)", async () => {
    const cleared = await runBtrain(["handoff", "update", "--repo", tmpDir, "--lane", "a", "--status", "in-progress", "--actor", "writer"], tmpDir)
    assert.equal(cleared.code, 0, cleared.stderr)
    let events = await readLaneEvents(tmpDir, "a")
    const byThird = await runBtrain(["handoff", "resolve", "--repo", tmpDir, "--lane", "a", "--summary", "not mine", "--actor", "third"], tmpDir)
    assert.notEqual(byThird.code, 0)
    assert.match(byThird.stderr, /L11, enforced/)
    assert.deepEqual(await readLaneEvents(tmpDir, "a"), events)
    const byReviewer = await runBtrain(["handoff", "resolve", "--repo", tmpDir, "--lane", "a", "--summary", "superseded", "--actor", "reviewer"], tmpDir)
    assert.equal(byReviewer.code, 0, byReviewer.stderr)
    assert.doesNotMatch(byReviewer.stdout, /transition-advisory/)
    events = await readLaneEvents(tmpDir, "a")
    assert.equal(lastEventOfType(events, "resolve").details["transition-advisory"], undefined)

    const again = await runBtrain(["handoff", "resolve", "--repo", tmpDir, "--lane", "a", "--summary", "twice", "--actor", "writer"], tmpDir)
    assert.equal(again.code, 1)
    assert.match(again.stderr, /spec 015 L14, enforced/)
    assert.match(again.stderr, /btrain handoff update/)
    assert.match(again.stderr, /btrain handoff claim/)
    assert.deepEqual(await readLaneEvents(tmpDir, "a"), events)
  })

  it("refuses a hand-rolled return to pr-review (L4 retired) and records L1 on a plain PR-flow resolve", async () => {
    const claim = await runBtrain(
      ["handoff", "claim", "--repo", tmpDir, "--lane", "b", "--task", "WS4 PR flow", "--owner", "writer", "--reviewer", "reviewer", "--files", "docs/"],
      tmpDir,
    )
    assert.equal(claim.code, 0, claim.stderr)
    await seedLegacyPrLink(tmpDir, "b", "7")
    const feedback = await runBtrain(
      ["handoff", "update", "--repo", tmpDir, "--lane", "b", "--status", "changes-requested", "--reason-code", "pr-review-feedback", "--actor", "writer"],
      tmpDir,
    )
    assert.equal(feedback.code, 0, feedback.stderr)
    assert.match(feedback.stdout, /transition-advisory L4/)

    // A changes-requested entered by hand, even with the pr-review-feedback reason code, is
    // not PR-flow changes-requested: provenance comes from the pr-poll event, so neither the
    // reviewer nor the owner meets row 12 here. Spec 023 WS3 retired the L4 target slice that
    // used to carry them. The genuine row 12 path is covered in test/pr-flow.test.mjs.
    let events = await readLaneEvents(tmpDir, "b")
    for (const actor of ["reviewer", "writer"]) {
      const denied = await runBtrain(["handoff", "update", "--repo", tmpDir, "--lane", "b", "--status", "pr-review", "--actor", actor, "--no-dispatch"], tmpDir)
      assert.notEqual(denied.code, 0, denied.stdout)
      assert.match(denied.stderr, /L4, enforced/)
      assert.match(denied.stderr, /btrain pr create --lane <id>/)
      assert.deepEqual(await readLaneEvents(tmpDir, "b"), events, `${actor}'s refused return wrote an event`)
    }

    // L1 needs a lane inside the PR flow, which only the designated rows now
    // reach, so the snapshot is seeded.
    await seedLaneStatus(tmpDir, "b", "pr-review")
    const plainResolve = await runBtrain(["handoff", "resolve", "--repo", tmpDir, "--lane", "b", "--summary", "done early", "--actor", "writer"], tmpDir)
    assert.equal(plainResolve.code, 0, plainResolve.stderr)
    assert.match(plainResolve.stdout, /warning: transition-advisory L1: handoff resolve `pr-review -> resolved`/)
    events = await readLaneEvents(tmpDir, "b")
    assert.equal(lastEventOfType(events, "resolve").details["transition-advisory"], "L1")
  })

  it("applies the Q8 reassignment rules: owner-only owner changes, no prior author as reviewer, L10 otherwise", async () => {
    const claim = await runBtrain(
      ["handoff", "claim", "--repo", tmpDir, "--lane", "a", "--task", "WS4 reassign", "--owner", "writer", "--reviewer", "reviewer", "--files", "src/"],
      tmpDir,
    )
    assert.equal(claim.code, 0, claim.stderr)

    const transfer = await runBtrain(["handoff", "update", "--repo", tmpDir, "--lane", "a", "--owner", "third", "--actor", "writer"], tmpDir)
    assert.equal(transfer.code, 0, transfer.stderr)
    assert.doesNotMatch(transfer.stdout, /transition-advisory/)
    assert.match(transfer.stdout, /active agent: third/)
    let events = await readLaneEvents(tmpDir, "a")
    let update = lastEventOfType(events, "update")
    assert.equal(update.details["transition-advisory"], undefined)
    assert.deepEqual(update.details.authorHistory, ["third", "writer"])
    assert.equal(update.details.ownerChanged, true)
    assert.equal(update.actor, "third", "the new owner is the recorded responsible actor")
    assert.equal(update.details.actingAgent, "writer")

    // spec 006 FR-7 routing reads that actor: a repair right after the transfer belongs to the new owner.
    const repairAfterTransfer = await runBtrain(buildRepairNeededArgs(tmpDir, { lane: "a", actor: "reviewer", reasonCode: "state-conflict" }), tmpDir)
    assert.equal(repairAfterTransfer.code, 0, repairAfterTransfer.stderr)
    assert.match(repairAfterTransfer.stdout, /repair owner: third/)
    const cleared = await runBtrain(["handoff", "update", "--repo", tmpDir, "--lane", "a", "--status", "in-progress", "--actor", "third"], tmpDir)
    assert.equal(cleared.code, 0, cleared.stderr)

    const valueless = await runBtrain(["handoff", "update", "--repo", tmpDir, "--lane", "a", "--actor", "third", "--reviewer"], tmpDir)
    assert.notEqual(valueless.code, 0)
    assert.match(valueless.stderr, /`--reviewer` requires an agent name/)
    const valuelessWithStatus = await runBtrain(
      [...laneNeedsReviewArgs(tmpDir, "a", "third"), "--owner"],
      tmpDir,
    )
    assert.notEqual(valuelessWithStatus.code, 0)
    assert.match(valuelessWithStatus.stderr, /`--owner` requires an agent name/)

    // Roles bundled with a status change still meet the row 20 guards: the owner hands
    // off to needs-review while making a prior author (writer) the reviewer.
    const beforeBundled = await readLaneEvents(tmpDir, "a")
    const bundled = await runBtrain([...laneNeedsReviewArgs(tmpDir, "a", "third"), "--reviewer", "writer"], tmpDir)
    assert.equal(bundled.code, 1, bundled.stderr)
    assert.match(bundled.stderr, /spec 015 L10, enforced/)
    const bundledEvents = await readLaneEvents(tmpDir, "a")
    assert.deepEqual(bundledEvents, beforeBundled)
    assert.equal(lastEventOfType(bundledEvents, "update").after.owner, "third")
    assert.equal(lastEventOfType(bundledEvents, "update").after.reviewer, "reviewer")
    assert.equal(lastEventOfType(bundledEvents, "update").after.status, "in-progress")

    const priorAuthorAsReviewer = await runBtrain(["handoff", "update", "--repo", tmpDir, "--lane", "a", "--reviewer", "writer", "--actor", "third"], tmpDir)
    assert.equal(priorAuthorAsReviewer.code, 1)
    assert.match(priorAuthorAsReviewer.stderr, /spec 015 L10, enforced/)
    assert.deepEqual(await readLaneEvents(tmpDir, "a"), bundledEvents)

    // Authority alone, on a fresh lane so the author-history guard cannot also fire: the
    // reviewer (a lane agent, not the owner, never an author) hands ownership to a third agent
    // while the reviewer role stays put.
    const freshClaim = await runBtrain(
      ["handoff", "claim", "--repo", tmpDir, "--lane", "b", "--task", "WS4 authority", "--owner", "writer", "--reviewer", "reviewer", "--files", "docs/"],
      tmpDir,
    )
    assert.equal(freshClaim.code, 0, freshClaim.stderr)
    const beforeTransfer = await readLaneEvents(tmpDir, "b")
    const ownerChangeByReviewer = await runBtrain(["handoff", "update", "--repo", tmpDir, "--lane", "b", "--owner", "third", "--actor", "reviewer"], tmpDir)
    assert.equal(ownerChangeByReviewer.code, 1)
    assert.match(ownerChangeByReviewer.stderr, /spec 015 L10, enforced/)
    assert.match(ownerChangeByReviewer.stderr, /Only the owner/)
    assert.deepEqual(await readLaneEvents(tmpDir, "b"), beforeTransfer)
    const replace = await runBtrain(["handoff", "update", "--repo", tmpDir, "--lane", "b", "--reviewer", "third", "--actor", "writer"], tmpDir)
    assert.equal(replace.code, 0, replace.stderr)
    assert.equal(lastEventOfType(await readLaneEvents(tmpDir, "b"), "update").details.reviewerLabAllowed, true)
    const release = await runBtrain(["handoff", "resolve", "--repo", tmpDir, "--lane", "b", "--summary", "authority probe done", "--actor", "writer"], tmpDir)
    assert.equal(release.code, 0, release.stderr)
  })

  it("refuses the reviewer's approval of a lane whose coverage was force-released until the owner's resync (L9 retired)", async () => {
    const claim = await runBtrain(
      ["handoff", "claim", "--repo", tmpDir, "--lane", "b", "--task", "WS4 L9", "--owner", "writer", "--reviewer", "reviewer", "--files", "docs/"],
      tmpDir,
    )
    assert.equal(claim.code, 0, claim.stderr)
    const review = await runBtrain(laneNeedsReviewArgs(tmpDir, "b", "writer"), tmpDir)
    assert.equal(review.code, 0, review.stderr)
    const grant = await runBtrain(
      ["override", "grant", "--repo", tmpDir, "--action", "force-release", "--lane", "b", "--requested-by", "reviewer", "--confirmed-by", "brian", "--reason", "hotfix elsewhere"],
      tmpDir,
    )
    assert.equal(grant.code, 0, grant.stderr)
    const release = await runBtrain(["locks", "release-lane", "--repo", tmpDir, "--lane", "b", "--actor", "reviewer"], tmpDir)
    assert.equal(release.code, 0, release.stderr)
    const locks = await runBtrain(["locks", "--repo", tmpDir], tmpDir)
    assert.doesNotMatch(locks.stdout, /b: docs\//)

    const refused = await runBtrain(["handoff", "resolve", "--repo", tmpDir, "--lane", "b", "--summary", "approved anyway", "--actor", "reviewer"], tmpDir)
    assert.notEqual(refused.code, 0, "the approval is refused while coverage is suspended")
    assert.match(refused.stderr + refused.stdout, /L9, enforced/)
    assert.match(refused.stderr + refused.stdout, /resync/)
    const stillReleased = await runBtrain(["locks", "--repo", tmpDir], tmpDir)
    assert.doesNotMatch(stillReleased.stdout, /b: docs\//, "a refused approval re-acquires nothing")
    const status = await runBtrain(["handoff", "--repo", tmpDir, "--lane", "b"], tmpDir)
    assert.match(status.stdout, /status: needs-review/)

    // The owner's resync (row 17: the same set) restores coverage; then the approval goes through.
    const resync = await runBtrain(["handoff", "update", "--repo", tmpDir, "--lane", "b", "--files", "docs/", "--actor", "writer"], tmpDir)
    assert.equal(resync.code, 0, resync.stderr)
    const approve = await runBtrain(["handoff", "resolve", "--repo", tmpDir, "--lane", "b", "--summary", "approved after resync", "--actor", "reviewer"], tmpDir)
    assert.equal(approve.code, 0, approve.stderr)
    assert.match(approve.stdout, /status: ready-for-pr/)
    const events = await readLaneEvents(tmpDir, "b")
    assert.equal(lastEventOfType(events, "resolve").details["transition-advisory"], undefined)

    // Leave lane b free for the next test: link a PR and let a closed outcome terminate it.
    const link = await runBtrain(["handoff", "update", "--repo", tmpDir, "--lane", "b", "--status", "pr-review", "--pr", "9", "--actor", "writer", "--no-dispatch"], tmpDir)
    assert.equal(link.code, 0, link.stderr)
    const done = await runBtrain(["handoff", "resolve", "--repo", tmpDir, "--lane", "b", "--summary", "abandon", "--actor", "writer"], tmpDir)
    assert.equal(done.code, 0, done.stderr)
    assert.match(done.stdout, /transition-advisory L1/)
  })

  it("refuses request-changes without a verifiable reviewer actor (L15 retired)", async () => {
    const claim = await runBtrain(
      ["handoff", "claim", "--repo", tmpDir, "--lane", "b", "--task", "WS4 L15", "--owner", "writer", "--reviewer", "reviewer", "--files", "docs/"],
      tmpDir,
    )
    assert.equal(claim.code, 0, claim.stderr)
    const review = await runBtrain(laneNeedsReviewArgs(tmpDir, "b", "writer"), tmpDir)
    assert.equal(review.code, 0, review.stderr)
    const before = await readLaneEvents(tmpDir, "b")
    const anonymous = await runBtrain(
      ["handoff", "request-changes", "--repo", tmpDir, "--lane", "b", "--reason-code", "spec-mismatch", "--summary", "who am I"],
      tmpDir,
    )
    assert.notEqual(anonymous.code, 0, "an unverified actor cannot request changes")
    assert.match(anonymous.stderr + anonymous.stdout, /L15, enforced/)
    assert.deepEqual(await readLaneEvents(tmpDir, "b"), before, "the refused request records nothing")
    const status = await runBtrain(["handoff", "--repo", tmpDir, "--lane", "b"], tmpDir)
    assert.match(status.stdout, /status: needs-review/)
  })
})

describe("spec 016 WS4: single-handoff claim over active work (L13)", () => {
  let tmpDir

  before(async () => {
    tmpDir = await makeTmpDir()
    const { execFile } = await import("node:child_process")
    const { promisify } = await import("node:util")
    const exec = promisify(execFile)
    await exec("git", ["init", tmpDir])
    await runBtrain(["init", tmpDir], tmpDir)
    await disableLanes(tmpDir)
  })

  after(async () => {
    await rmDir(tmpDir)
  })

  it("applies the Q8 reassignment guards in single-handoff mode too (L10 and the author history)", async () => {
    await setActiveAgents(tmpDir, ["WriterBot", "ReviewerBot", "ThirdBot"])
    const claim = await runBtrain(["handoff", "claim", "--repo", tmpDir, "--task", "single reassign", "--owner", "WriterBot", "--reviewer", "ReviewerBot"], tmpDir)
    assert.equal(claim.code, 0, claim.stderr)
    const eventsFile = path.join(tmpDir, ".btrain", "events", "repo.jsonl")
    const beforeTransfer = await fs.readFile(eventsFile, "utf8")
    const byReviewer = await runBtrain(["handoff", "update", "--repo", tmpDir, "--owner", "ThirdBot", "--actor", "ReviewerBot"], tmpDir, { BTRAIN_AGENT: "ReviewerBot" })
    assert.equal(byReviewer.code, 1)
    assert.match(byReviewer.stderr, /spec 015 L10, enforced/)
    assert.equal(await fs.readFile(eventsFile, "utf8"), beforeTransfer)
    const transferred = await runBtrain(["handoff", "update", "--repo", tmpDir, "--owner", "ThirdBot", "--actor", "WriterBot"], tmpDir, { BTRAIN_AGENT: "WriterBot" })
    assert.equal(transferred.code, 0, transferred.stderr)
    const byOwner = await runBtrain(["handoff", "update", "--repo", tmpDir, "--reviewer", "WriterBot", "--actor", "ThirdBot"], tmpDir, { BTRAIN_AGENT: "ThirdBot" })
    assert.equal(byOwner.code, 1)
    assert.match(byOwner.stderr, /spec 015 L10, enforced/)
    // Leave the handoff resolved for the L13 test that follows (ThirdBot owns it now).
    const release = await runBtrain(["handoff", "resolve", "--repo", tmpDir, "--summary", "single reassign done", "--actor", "ThirdBot"], tmpDir, { BTRAIN_AGENT: "ThirdBot" })
    assert.equal(release.code, 0, release.stderr)
  })

  it("accepts the overwrite with the L13 advisory during the FR-5 window", async () => {
    const first = await runBtrain(["handoff", "claim", "--repo", tmpDir, "--task", "first", "--owner", "WriterBot", "--reviewer", "ReviewerBot"], tmpDir)
    assert.equal(first.code, 0, first.stderr)
    assert.doesNotMatch(first.stdout, /transition-advisory/)
    const second = await runBtrain(["handoff", "claim", "--repo", tmpDir, "--task", "second", "--owner", "ReviewerBot", "--reviewer", "WriterBot"], tmpDir)
    assert.equal(second.code, 0, second.stderr)
    assert.match(second.stdout, /warning: transition-advisory L13: handoff claim `in-progress` by `ReviewerBot`/)
  })
})

describe("btrain doctor", () => {
  let tmpDir

  before(async () => {
    tmpDir = await makeTmpDir()
    const { execFile } = await import("node:child_process")
    const { promisify } = await import("node:util")
    const exec = promisify(execFile)
    await exec("git", ["init", tmpDir])
    await runBtrain(["init", tmpDir], tmpDir)
    await disableLanes(tmpDir)
  })

  after(async () => {
    await rmDir(tmpDir)
  })

  it("reports healthy for a freshly initialized repo", async () => {
    const { stdout } = await runBtrain(["doctor", "--repo", tmpDir], tmpDir)
    assert.ok(stdout.includes("healthy: yes"), `Expected healthy repo: ${stdout}`)
  })

  it("warns when an active agent has no configured runner", async () => {
    const repoDir = await makeTmpDir()
    try {
      const { execFile } = await import("node:child_process")
      const { promisify } = await import("node:util")
      const exec = promisify(execFile)
      await exec("git", ["init", repoDir])
      await runBtrain(
        ["init", repoDir, "--agent", "Claude", "--agent", "GPT"],
        repoDir,
      )
      await setRunnerConfig(repoDir, ['"Claude" = "claude -p"'])

      const { stdout } = await runBtrain(["doctor", "--repo", repoDir], repoDir)
      assert.match(stdout, /Active agent "GPT" has no configured runner/)
      assert.match(stdout, /\[agents\.runners\]/)
    } finally {
      await rmDir(repoDir)
    }
  })

  it("surfaces stale resolved handoffs as repurpose-ready", async () => {
    const handoffPath = path.join(tmpDir, ".claude", "collab", "HANDOFF_A.md")
    const content = await fs.readFile(handoffPath, "utf8")
    const updated = content
      .replace("Status: idle", "Status: resolved")
      .replace(/^Last Updated: .*$/m, "Last Updated: GPT 2000-01-01T00:00:00.000Z")
    await fs.writeFile(handoffPath, updated, "utf8")

    const statusResult = await runBtrain(["status", "--repo", tmpDir], tmpDir)
    assert.ok(statusResult.stdout.includes("repurpose-ready"), statusResult.stdout)

    const doctorResult = await runBtrain(["doctor", "--repo", tmpDir], tmpDir)
    assert.ok(doctorResult.stdout.includes("repurpose-ready"), doctorResult.stdout)
  })
})

describe("btrain doctor feedback monitoring", () => {
  let tmpDir

  before(async () => {
    tmpDir = await makeTmpDir()
    const { execFile } = await import("node:child_process")
    const { promisify } = await import("node:util")
    const exec = promisify(execFile)
    await exec("git", ["init", tmpDir])
    await runBtrain(["init", tmpDir], tmpDir)
  })

  after(async () => {
    await rmDir(tmpDir)
  })

  it("init scaffolds FEEDBACK_LOG.md", async () => {
    const feedbackPath = path.join(tmpDir, ".claude", "collab", "FEEDBACK_LOG.md")
    const content = await fs.readFile(feedbackPath, "utf8")
    assert.ok(content.includes("Feedback Log"), content)
    assert.ok(!content.includes("{{repoName}}"), "Template variables should be rendered")
  })

  it("init --core-only skips FEEDBACK_LOG.md and feedback guidance in managed block", async () => {
    const coreOnlyDir = await makeTmpDir()
    try {
      const { execFile } = await import("node:child_process")
      const { promisify } = await import("node:util")
      const exec = promisify(execFile)
      await exec("git", ["init", coreOnlyDir])
      await runBtrain(["init", coreOnlyDir, "--core-only"], coreOnlyDir)
      const feedbackPath = path.join(coreOnlyDir, ".claude", "collab", "FEEDBACK_LOG.md")
      const exists = await fs.access(feedbackPath).then(() => true, () => false)
      assert.ok(!exists, "FEEDBACK_LOG.md should not be created with --core-only")
      const agentsContent = await fs.readFile(path.join(coreOnlyDir, "AGENTS.md"), "utf8")
      assert.ok(!agentsContent.includes("feedback-triage"), "AGENTS.md should not mention feedback-triage with --core-only")
      assert.ok(!agentsContent.includes("bug-fix"), "AGENTS.md should not mention bug-fix with --core-only")
      const claudeContent = await fs.readFile(path.join(coreOnlyDir, "CLAUDE.md"), "utf8")
      assert.ok(!claudeContent.includes("feedback-triage"), "CLAUDE.md should not mention feedback-triage with --core-only")
      assert.ok(!claudeContent.includes("bug-fix"), "CLAUDE.md should not mention bug-fix with --core-only")
    } finally {
      await rmDir(coreOnlyDir)
    }
  })

  it("doctor warns on stale feedback entries", async () => {
    const feedbackPath = path.join(tmpDir, ".claude", "collab", "FEEDBACK_LOG.md")
    const staleEntry = [
      "# Feedback Log",
      "",
      "## FB-BUG-001: Button does not work",
      "- **Reported:** 2020-01-01",
      "- **Category:** BUG",
      "- **Status:** new",
      "",
    ].join("\n")
    await fs.writeFile(feedbackPath, staleEntry, "utf8")
    const { stdout } = await runBtrain(["doctor", "--repo", tmpDir], tmpDir)
    assert.ok(stdout.includes("FB-BUG-001"), stdout)
    assert.ok(stdout.includes("days"), stdout)
  })

  it("doctor warns on missing required fields", async () => {
    const feedbackPath = path.join(tmpDir, ".claude", "collab", "FEEDBACK_LOG.md")
    const badEntry = [
      "# Feedback Log",
      "",
      "## FB-BUG-002: Another issue",
      "- **Reported:** 2025-01-01",
      "- **Notes:** something",
      "",
    ].join("\n")
    await fs.writeFile(feedbackPath, badEntry, "utf8")
    const { stdout } = await runBtrain(["doctor", "--repo", tmpDir], tmpDir)
    assert.ok(stdout.includes("missing Category"), stdout)
    assert.ok(stdout.includes("missing Status"), stdout)
  })

  it("doctor does not warn on healthy entries", async () => {
    const feedbackPath = path.join(tmpDir, ".claude", "collab", "FEEDBACK_LOG.md")
    const healthyContent = [
      "# Feedback Log",
      "",
      "## FB-BUG-001: Fixed issue",
      "- **Reported:** 2025-04-01",
      "- **Category:** BUG",
      "- **Status:** verified",
      "",
    ].join("\n")
    await fs.writeFile(feedbackPath, healthyContent, "utf8")
    const { stdout } = await runBtrain(["doctor", "--repo", tmpDir], tmpDir)
    assert.ok(!stdout.includes("FB-BUG-001"), stdout)
  })

  it("doctor warns when FEEDBACK_LOG.md is missing", async () => {
    const feedbackPath = path.join(tmpDir, ".claude", "collab", "FEEDBACK_LOG.md")
    await fs.unlink(feedbackPath).catch(() => {})
    const { stdout } = await runBtrain(["doctor", "--repo", tmpDir], tmpDir)
    assert.ok(stdout.includes("FEEDBACK_LOG.md"), stdout)
  })

  it("--skip-feedback suppresses feedback warnings", async () => {
    // feedback log is already missing from the previous test
    const { stdout } = await runBtrain(["doctor", "--repo", tmpDir, "--skip-feedback"], tmpDir)
    assert.ok(!stdout.includes("FEEDBACK_LOG.md"), stdout)
  })

  it("feedback disabled in config suppresses warnings", async () => {
    const tomlPath = path.join(tmpDir, ".btrain", "project.toml")
    const toml = await fs.readFile(tomlPath, "utf8")
    await fs.writeFile(tomlPath, toml + "\n[feedback]\nenabled = false\n", "utf8")
    const { stdout } = await runBtrain(["doctor", "--repo", tmpDir], tmpDir)
    assert.ok(!stdout.includes("FEEDBACK_LOG.md"), stdout)
    // Restore
    await fs.writeFile(tomlPath, toml, "utf8")
  })
})

describe("btrain doctor --repair", () => {
  it("releases stale lane locks as a safe mechanical repair", async () => {
    const tmpDir = await makeTmpDir()
    const { execFile } = await import("node:child_process")
    const { promisify } = await import("node:util")
    const exec = promisify(execFile)

    try {
      await exec("git", ["init", tmpDir])
      await runBtrain(["init", tmpDir], tmpDir)
      await enableLanes(tmpDir)
      await runBtrain(["init", tmpDir], tmpDir)
      await runBtrain(
        [
          "handoff",
          "claim",
          "--repo",
          tmpDir,
          "--lane",
          "a",
          "--task",
          "Stale lock repair",
          "--owner",
          "WriterBot",
          "--reviewer",
          "ReviewerBot",
          "--files",
          "src/stale-lock.ts",
        ],
        tmpDir,
      )

      const handoffPath = path.join(tmpDir, ".claude", "collab", "HANDOFF_A.md")
      const handoffContent = await fs.readFile(handoffPath, "utf8")
      const staleContent = handoffContent
        .replace("Status: in-progress", "Status: resolved")
        .replace(
          /^Next Action: .*$/m,
          "Next Action: Manual edit left the lane resolved while locks stayed behind.",
        )
      await fs.writeFile(handoffPath, staleContent, "utf8")

      const beforeDoctor = await runBtrain(["doctor", "--repo", tmpDir], tmpDir)
      assert.ok(beforeDoctor.stdout.includes("Stale lock: lane a"), beforeDoctor.stdout)

      const repairDoctor = await runBtrain(["doctor", "--repo", tmpDir, "--repair"], tmpDir)
      assert.equal(repairDoctor.code, 0, repairDoctor.stderr)
      assert.ok(repairDoctor.stdout.includes("repairs: lane a: released 1 stale lock"), repairDoctor.stdout)
      assert.ok(!repairDoctor.stdout.includes("Stale lock: lane a"), repairDoctor.stdout)

      const locks = JSON.parse(await fs.readFile(path.join(tmpDir, ".btrain", "locks.json"), "utf8"))
      assert.equal(locks.locks.filter((lock) => lock.lane === "a").length, 0)

      const events = await readJsonLines(path.join(tmpDir, ".btrain", "events", "lane-a.jsonl"))
      assert.ok(
        events.some((event) => event.type === "watchdog-repair" && event.details?.repairType === "release-stale-locks"),
        events.map((event) => `${event.type}:${event.details?.repairType || ""}`).join(", "),
      )
    } finally {
      await rmDir(tmpDir)
    }
  })

  it("runs history compaction as a backstop repair", async () => {
    const tmpDir = await makeTmpDir()
    const { execFile } = await import("node:child_process")
    const { promisify } = await import("node:util")
    const exec = promisify(execFile)

    try {
      await exec("git", ["init", tmpDir])
      await runBtrain(["init", tmpDir], tmpDir)
      await disableLanes(tmpDir)

      const handoffPath = path.join(tmpDir, ".claude", "collab", "HANDOFF_A.md")
      const handoffContent = await fs.readFile(handoffPath, "utf8")
      const overflowEntries = [
        "- 2026-04-01 WriterBot: History 5",
        "- 2026-03-31 WriterBot: History 4",
        "- 2026-03-30 WriterBot: History 3",
        "- 2026-03-29 WriterBot: History 2",
        "- 2026-03-28 WriterBot: History 1",
      ].join("\n")
      const overflowContent = handoffContent.replace(/## Previous Handoffs[\s\S]*$/, `## Previous Handoffs\n\n${overflowEntries}\n`)
      await fs.writeFile(handoffPath, overflowContent, "utf8")

      const repairDoctor = await runBtrain(["doctor", "--repo", tmpDir, "--repair"], tmpDir)
      assert.equal(repairDoctor.code, 0, repairDoctor.stderr)
      assert.ok(repairDoctor.stdout.includes("repairs: current handoff: archived 2, kept 3"), repairDoctor.stdout)

      const compactedContent = await fs.readFile(handoffPath, "utf8")
      const warmEntries = [...compactedContent.matchAll(/^- \d{4}-\d{2}-\d{2}\b/gm)]
      assert.equal(warmEntries.length, 3)
      assert.ok(compactedContent.includes("History 5"), compactedContent)
      assert.ok(compactedContent.includes("History 4"), compactedContent)
      assert.ok(compactedContent.includes("History 3"), compactedContent)
      assert.ok(!compactedContent.includes("History 2"), compactedContent)

      const archivePath = path.join(tmpDir, ".btrain", "history", "repo.md")
      const archiveContent = await fs.readFile(archivePath, "utf8")
      assert.ok(archiveContent.includes("History 1"), archiveContent)
      assert.ok(archiveContent.includes("History 2"), archiveContent)

      const events = await readJsonLines(path.join(tmpDir, ".btrain", "events", "repo.jsonl"))
      assert.ok(
        events.some((event) => event.type === "history-compact" && event.actor === "btrain doctor"),
        events.map((event) => `${event.type}:${event.actor}`).join(", "),
      )
    } finally {
      await rmDir(tmpDir)
    }
  })
})

// ──────────────────────────────────────────────
// Integration tests: btrain sync-templates
// ──────────────────────────────────────────────

describe("btrain sync-templates", () => {
  let tmpDir

  before(async () => {
    tmpDir = await makeTmpDir()
    const { execFile } = await import("node:child_process")
    const { promisify } = await import("node:util")
    const exec = promisify(execFile)
    await exec("git", ["init", tmpDir])
    await runBtrain(["init", tmpDir], tmpDir)
    await disableLanes(tmpDir)
  })

  after(async () => {
    await rmDir(tmpDir)
  })

  it("reports unchanged after fresh init", async () => {
    const { stdout } = await runBtrain(["sync-templates", "--repo", tmpDir], tmpDir)
    assert.ok(stdout.includes("unchanged"), `Expected unchanged: ${stdout}`)
  })

  it("detects and fixes managed block drift", async () => {
    // Tamper with the managed block in AGENTS.md
    const agentsPath = path.join(tmpDir, "AGENTS.md")
    const content = await fs.readFile(agentsPath, "utf8")
    const tampered = content.replace("Always use CLI commands", "Tampered text")
    await fs.writeFile(agentsPath, tampered, "utf8")

    // sync-templates should fix it
    const { stdout } = await runBtrain(["sync-templates", "--repo", tmpDir], tmpDir)
    assert.ok(stdout.includes("updated") || stdout.includes("AGENTS.md"), `Expected update: ${stdout}`)

    // Verify the fix
    const fixed = await fs.readFile(agentsPath, "utf8")
    assert.ok(fixed.includes("Always use CLI commands"), "Managed block should be restored")
  })
})

// ──────────────────────────────────────────────
// Integration tests: btrain go
// ──────────────────────────────────────────────

describe("btrain go", () => {
  let tmpDir

  before(async () => {
    tmpDir = await makeTmpDir()
    const { execFile } = await import("node:child_process")
    const { promisify } = await import("node:util")
    const exec = promisify(execFile)
    await exec("git", ["init", tmpDir])
    await runBtrain(["init", tmpDir], tmpDir)
  })

  after(async () => {
    await rmDir(tmpDir)
  })

  it("outputs bootstrap context with all expected sections", async () => {
    const { stdout, code } = await runBtrain(["go", "--repo", tmpDir], tmpDir)
    assert.equal(code, 0, stdout)
    assert.ok(stdout.includes("# btrain go"), stdout)
    assert.ok(stdout.includes("## Agent instructions"), stdout)
    assert.ok(stdout.includes("CLAUDE.md"), stdout)
    assert.ok(stdout.includes("AGENTS.md"), stdout)
    assert.ok(stdout.includes("## Project config"), stdout)
    assert.ok(stdout.includes(".btrain/project.toml"), stdout)
    assert.ok(stdout.includes("## Current handoff state"), stdout)
    assert.ok(stdout.includes("Do NOT read .claude/collab/HANDOFF_*.md directly"), stdout)
    assert.ok(stdout.includes("## File locks"), stdout)
    assert.ok(stdout.includes("## Skills"), stdout)
    assert.ok(stdout.includes("## Quick-start commands"), stdout)
    assert.ok(stdout.includes("btrain handoff"), stdout)
  })

  it("lists configured agents and lanes", async () => {
    const { stdout } = await runBtrain(["go", "--repo", tmpDir], tmpDir)
    assert.ok(stdout.includes("agents:"), stdout)
    assert.ok(stdout.includes("lanes:"), stdout)
  })

  it("does not report no conflicts when GitHub mergeability is unknown", async () => {
    const prTmpDir = await makeTmpDir()
    const { execFile } = await import("node:child_process")
    const { promisify } = await import("node:util")
    const exec = promisify(execFile)
    await exec("git", ["init", prTmpDir])
    await runBtrain(["init", prTmpDir], prTmpDir)

    const ghBinDir = path.join(prTmpDir, "fake-gh-bin")
    await fs.mkdir(ghBinDir, { recursive: true })
    await writeExecutable(
      path.join(ghBinDir, "gh"),
      `#!/usr/bin/env node
const args = process.argv.slice(2)
if (args[0] === "pr" && args[1] === "view") {
  console.log(JSON.stringify({
    url: "https://github.com/example/repo/pull/42",
    mergeable: "UNKNOWN",
    mergeStateStatus: "UNKNOWN",
  }))
  process.exit(0)
}
console.error("unexpected gh args: " + args.join(" "))
process.exit(1)
`,
    )

    try {
      const claim = await runBtrain(
        [
          "handoff",
          "claim",
          "--repo",
          prTmpDir,
          "--lane",
          "a",
          "--task",
          "Unknown mergeability",
          "--owner",
          "OwnerBot",
          "--reviewer",
          "ReviewBot",
          "--files",
          "README.md",
          "--pr",
          "42",
        ],
        prTmpDir,
      )
      assert.equal(claim.code, 0, claim.stderr || claim.stdout)

      const { stdout, code } = await runBtrain(
        ["go", "--repo", prTmpDir],
        prTmpDir,
        { PATH: `${ghBinDir}:${process.env.PATH || ""}` },
      )

      assert.equal(code, 0, stdout)
      assert.ok(stdout.includes("Conflicts: UNKNOWN"), stdout)
      assert.ok(!stdout.includes("Conflicts: NO"), stdout)
    } finally {
      await rmDir(prTmpDir)
    }
  })
})

// ──────────────────────────────────────────────
// Integration tests: btrain review status
// ──────────────────────────────────────────────

describe("btrain review status", () => {
  let tmpDir

  before(async () => {
    tmpDir = await makeTmpDir()
    const { execFile } = await import("node:child_process")
    const { promisify } = await import("node:util")
    const exec = promisify(execFile)
    await exec("git", ["init", tmpDir])
    await runBtrain(["init", tmpDir], tmpDir)
    await disableLanes(tmpDir)
  })

  after(async () => {
    await rmDir(tmpDir)
  })

  it("reports review configuration", async () => {
    const { stdout } = await runBtrain(["review", "status", "--repo", tmpDir], tmpDir)
    assert.ok(stdout.includes("mode:"), `Expected mode in output: ${stdout}`)
    assert.ok(stdout.includes("manual"), `Expected manual mode: ${stdout}`)
  })
})

// ──────────────────────────────────────────────
// Integration tests: hybrid review mode
// ──────────────────────────────────────────────

describe("hybrid review mode", () => {
  let tmpDir

  before(async () => {
    tmpDir = await makeTmpDir()
    const { execFile } = await import("node:child_process")
    const { promisify } = await import("node:util")
    const exec = promisify(execFile)
    await exec("git", ["init", tmpDir])
    await runBtrain(["init", tmpDir], tmpDir)
    await disableLanes(tmpDir)

    // Set project.toml to hybrid mode with triggers
    const tomlPath = path.join(tmpDir, ".btrain", "project.toml")
    const toml = await fs.readFile(tomlPath, "utf8")
    const updated = toml
      .replace('default_review_mode = "manual"', 'default_review_mode = "hybrid"')
      .replace("[reviews]", `[reviews]\nparallel_enabled = true\nhybrid_path_triggers = ["auth", "routes", "scoring"]\nhybrid_content_triggers = ["(password|token)", "(score|weight)"]`)
    await fs.writeFile(tomlPath, updated, "utf8")
  })

  after(async () => {
    await rmDir(tmpDir)
  })

  it("review status shows hybrid mode from project config", async () => {
    const { stdout } = await runBtrain(["review", "status", "--repo", tmpDir], tmpDir)
    assert.ok(stdout.includes("hybrid"), `Expected hybrid mode in output: ${stdout}`)
    assert.ok(stdout.includes("project-config"), `Expected project-config source: ${stdout}`)
  })

  it("project config takes priority over default handoff mode", async () => {
    // Claim a handoff (which sets default reviewMode: manual)
    await runBtrain(
      ["handoff", "claim", "--repo", tmpDir, "--task", "Hybrid test", "--owner", "Bot1", "--reviewer", "Bot2"],
      tmpDir,
    )

    // Review status should still show hybrid from project config
    const { stdout } = await runBtrain(["review", "status", "--repo", tmpDir], tmpDir)
    assert.ok(stdout.includes("hybrid"), `Expected hybrid despite handoff default: ${stdout}`)
    assert.ok(stdout.includes("project-config"), `Expected project-config source: ${stdout}`)
  })

  it("explicit handoff --mode overrides project config", async () => {
    // Claim with explicit --mode parallel (should override hybrid project config)
    await runBtrain(
      ["handoff", "claim", "--repo", tmpDir, "--task", "Override test", "--owner", "Bot1", "--reviewer", "Bot2", "--mode", "parallel"],
      tmpDir,
    )

    // Review status should show parallel from handoff, not hybrid from config
    const { stdout } = await runBtrain(["review", "status", "--repo", tmpDir], tmpDir)
    assert.ok(stdout.includes("parallel"), `Expected parallel from explicit handoff: ${stdout}`)
    assert.ok(stdout.includes("handoff"), `Expected handoff source: ${stdout}`)
  })
})

// ──────────────────────────────────────────────
// Integration tests: btrain loop
// ──────────────────────────────────────────────

describe("btrain loop", () => {
  let tmpDir

  before(async () => {
    tmpDir = await makeTmpDir()
    const { execFile } = await import("node:child_process")
    const { promisify } = await import("node:util")
    const exec = promisify(execFile)
    await exec("git", ["init", tmpDir])
    await runBtrain(["init", tmpDir], tmpDir)
    await disableLanes(tmpDir)
  })

  after(async () => {
    await rmDir(tmpDir)
  })

  it("prints the next notify dispatch in dry-run mode", async () => {
    await setRunnerConfig(tmpDir, ['"OwnerBot" = "notify"'])
    await runBtrain(
      ["handoff", "claim", "--repo", tmpDir, "--task", "Loop dry run", "--owner", "OwnerBot", "--reviewer", "ReviewBot"],
      tmpDir,
    )

    const { stdout, code } = await runBtrain(
      ["loop", "--repo", tmpDir, "--dry-run", "--poll-interval", "0.05"],
      tmpDir,
    )

    assert.equal(code, 0)
    assert.ok(stdout.includes("loop context:"), stdout)
    assert.ok(stdout.includes("selected agent:"), stdout)
    assert.ok(stdout.includes("reason: handoff status is in-progress, so the active agent acts next"), stdout)
    assert.ok(stdout.includes("harness profile: default"), stdout)
    assert.ok(stdout.includes("dispatch prompt: bth"), stdout)
    assert.ok(!stdout.includes("bth (+ delegation packet)"), stdout)
    assert.ok(stdout.includes("delegation packet:"), stdout)
    assert.ok(stdout.includes("objective: Loop dry run"), stdout)
    assert.ok(stdout.includes("prompt: bth"), stdout)
    assert.ok(stdout.includes("dry-run round 1: wait for OwnerBot (notify mode)"), stdout)
    assert.ok(stdout.includes("status: dry-run"), stdout)
  })

  it("uses the configured active harness profile prompt when a repo-local profile exists", async () => {
    const ownerRunner = path.join(tmpDir, "owner-custom-prompt.js")
    const capturedPromptPath = path.join(tmpDir, "owner-custom-prompt.txt")
    const harnessDir = path.join(tmpDir, ".btrain", "harness", "profiles")

    await fs.mkdir(harnessDir, { recursive: true })
    await fs.writeFile(
      path.join(harnessDir, "brief.json"),
      JSON.stringify(
        {
          id: "brief",
          loop: {
            dispatchPrompt: "brief-bth",
          },
        },
        null,
        2,
      ),
      "utf8",
    )
    await setActiveHarnessProfile(tmpDir, "brief")

    await writeExecutable(
      ownerRunner,
      `#!/usr/bin/env node
const fs = require("node:fs")
const handoffPath = ".claude/collab/HANDOFF_A.md"
fs.writeFileSync(${JSON.stringify(capturedPromptPath)}, process.argv.slice(2).join("\\n"), "utf8")
const content = fs.readFileSync(handoffPath, "utf8")
const updated = content
  .replace("Status: in-progress", "Status: resolved")
  .replace(/Last Updated: .*$/, "Last Updated: OwnerBot 2026-03-15T12:00:00.000Z")
fs.writeFileSync(handoffPath, updated)
console.log("captured custom harness prompt")
`,
    )

    await setRunnerConfig(tmpDir, [`"OwnerBot" = "${ownerRunner}"`])
    await runBtrain(
      ["handoff", "claim", "--repo", tmpDir, "--task", "Custom harness prompt", "--owner", "OwnerBot", "--reviewer", "ReviewBot"],
      tmpDir,
    )

    const { stdout, code } = await runBtrain(
      ["loop", "--repo", tmpDir, "--max-rounds", "1", "--timeout", "5", "--poll-interval", "0.05"],
      tmpDir,
    )

    assert.equal(code, 0, stdout)
    assert.ok(stdout.includes("harness profile: brief"), stdout)
    assert.ok(stdout.includes("dispatch prompt: brief-bth"), stdout)
    assert.ok(stdout.includes("prompt: brief-bth"), stdout)

    const capturedPrompt = await fs.readFile(capturedPromptPath, "utf8")
    assert.equal(capturedPrompt.trim(), "brief-bth")
  })

  it("fails with a clear fix when the configured harness profile is missing", async () => {
    await setActiveHarnessProfile(tmpDir, "missing-profile")

    const { stderr, code } = await runBtrain(["loop", "--repo", tmpDir, "--dry-run"], tmpDir)

    assert.equal(code, 1, stderr)
    assert.ok(stderr.includes('Unknown harness profile "missing-profile".'), stderr)
    assert.ok(stderr.includes('Set [harness].active_profile to "default"'), stderr)
  })

  it("surfaces malformed repo-local harness profiles with a repair hint", async () => {
    const harnessDir = path.join(tmpDir, ".btrain", "harness", "profiles")

    await fs.mkdir(harnessDir, { recursive: true })
    await fs.writeFile(path.join(harnessDir, "broken.json"), "{\n  invalid json\n", "utf8")
    await setActiveHarnessProfile(tmpDir, "broken")

    const { stderr, code } = await runBtrain(["loop", "--repo", tmpDir, "--dry-run"], tmpDir)

    assert.equal(code, 1, stderr)
    assert.ok(stderr.includes('Failed to load harness profile "broken".'), stderr)
    assert.ok(stderr.includes("repair .btrain/harness/profiles/broken.json"), stderr)
  })

  it("dispatches bare bth and surfaces the delegation packet through btrain handoff", async () => {
    const ownerRunner = path.join(tmpDir, "owner-capture-prompt.js")
    const capturedPromptPath = path.join(tmpDir, "owner-captured-prompt.txt")

    await setActiveHarnessProfile(tmpDir, "default")

    await writeExecutable(
      ownerRunner,
      `#!/usr/bin/env node
const fs = require("node:fs")
const promptPath = ${JSON.stringify(capturedPromptPath)}
const handoffPath = ".claude/collab/HANDOFF_A.md"
fs.writeFileSync(promptPath, process.argv.slice(2).join("\\n"), "utf8")
const content = fs.readFileSync(handoffPath, "utf8")
const updated = content
  .replace("Status: in-progress", "Status: resolved")
  .replace(/Last Updated: .*$/, "Last Updated: OwnerBot 2026-03-15T12:00:00.000Z")
fs.writeFileSync(handoffPath, updated)
console.log("captured prompt and resolved the handoff")
`,
    )

    await setRunnerConfig(tmpDir, [`"OwnerBot" = "${ownerRunner}"`])
    await runBtrain(
      ["handoff", "claim", "--repo", tmpDir, "--task", "Loop prompt capture", "--owner", "OwnerBot", "--reviewer", "ReviewBot"],
      tmpDir,
    )
    await runBtrain(
      [
        "handoff",
        "update",
        "--repo",
        tmpDir,
        "--objective",
        "Ship Option A loop dispatch.",
        "--deliverable",
        "A dispatched prompt that trusts btrain handoff to carry the lane contract.",
        "--constraint",
        "Keep the handoff trigger anchored on bth.",
        "--acceptance",
        "The runner receives only bth in its prompt payload.",
        "--budget",
        "One loop-driven regression test.",
        "--done-when",
        "btrain handoff surfaces the full packet so dispatched prompts stay bare.",
        "--actor",
        "OwnerBot",
      ],
      tmpDir,
    )

    const { stdout, code } = await runBtrain(
      ["loop", "--repo", tmpDir, "--max-rounds", "1", "--timeout", "5", "--poll-interval", "0.05"],
      tmpDir,
    )

    assert.equal(code, 0)
    assert.ok(stdout.includes("delegation packet:"), stdout)
    assert.ok(stdout.includes("captured prompt and resolved the handoff"), stdout)
    assert.ok(!stdout.includes("bth (+ delegation packet)"), stdout)

    const capturedPrompt = await fs.readFile(capturedPromptPath, "utf8")
    assert.equal(capturedPrompt.trim(), "bth")
    assert.ok(!capturedPrompt.includes("Delegation Packet:"), capturedPrompt)
    assert.ok(!capturedPrompt.includes("Objective:"), capturedPrompt)
    assert.ok(!capturedPrompt.includes("Ship Option A loop dispatch."), capturedPrompt)

    const handoffResult = await runBtrain(["handoff", "--repo", tmpDir], tmpDir)
    assert.ok(handoffResult.stdout.includes("objective: Ship Option A loop dispatch."), handoffResult.stdout)
    assert.ok(
      handoffResult.stdout.includes(
        "deliverable: A dispatched prompt that trusts btrain handoff to carry the lane contract.",
      ),
      handoffResult.stdout,
    )
    assert.ok(handoffResult.stdout.includes("constraints:"), handoffResult.stdout)
    assert.ok(
      handoffResult.stdout.includes("  - Keep the handoff trigger anchored on bth."),
      handoffResult.stdout,
    )
    assert.ok(handoffResult.stdout.includes("acceptance:"), handoffResult.stdout)
    assert.ok(
      handoffResult.stdout.includes("  - The runner receives only bth in its prompt payload."),
      handoffResult.stdout,
    )
    assert.ok(
      handoffResult.stdout.includes("budget: One loop-driven regression test."),
      handoffResult.stdout,
    )
    assert.ok(
      handoffResult.stdout.includes(
        "done when: btrain handoff surfaces the full packet so dispatched prompts stay bare.",
      ),
      handoffResult.stdout,
    )
  })

  it("dispatches owner then reviewer and exits once the handoff resolves", async () => {
    const ownerRunner = path.join(tmpDir, "owner-runner.js")
    const reviewerRunner = path.join(tmpDir, "reviewer-runner.js")

    await writeExecutable(
      ownerRunner,
      `#!/usr/bin/env node
const fs = require("node:fs")
const handoffPath = ".claude/collab/HANDOFF_A.md"
const content = fs.readFileSync(handoffPath, "utf8")
const updated = content
  .replace("Status: in-progress", "Status: needs-review")
  .replace(/Last Updated: .*$/, "Last Updated: OwnerBot 2026-03-15T12:00:00.000Z")
fs.writeFileSync(handoffPath, updated)
console.log("owner runner updated handoff to needs-review")
`,
    )

    await writeExecutable(
      reviewerRunner,
      `#!/usr/bin/env node
const fs = require("node:fs")
const handoffPath = ".claude/collab/HANDOFF_A.md"
const content = fs.readFileSync(handoffPath, "utf8")
const updated = content
  .replace("Status: needs-review", "Status: resolved")
  .replace(/Last Updated: .*$/, "Last Updated: ReviewBot 2026-03-15T12:00:01.000Z")
fs.writeFileSync(handoffPath, updated)
console.log("reviewer runner resolved the handoff")
`,
    )

    await setRunnerConfig(tmpDir, [`"OwnerBot" = "${ownerRunner}"`, `"ReviewBot" = "${reviewerRunner}"`, "[agents.labs]", 'OwnerBot = "openai"', 'ReviewBot = "anthropic"'])
    await runBtrain(
      ["handoff", "claim", "--repo", tmpDir, "--task", "Loop relay", "--owner", "OwnerBot", "--reviewer", "ReviewBot"],
      tmpDir,
    )

    const { stdout, code } = await runBtrain(
      ["loop", "--repo", tmpDir, "--max-rounds", "4", "--timeout", "5", "--poll-interval", "0.05"],
      tmpDir,
    )

    assert.equal(code, 0)
    assert.ok(stdout.includes("dispatch OwnerBot"), stdout)
    assert.ok(stdout.includes("dispatch ReviewBot"), stdout)
    assert.ok(stdout.includes("agent stdout:"), stdout)
    assert.ok(stdout.includes("owner runner updated handoff to needs-review"), stdout)
    assert.ok(stdout.includes("reviewer runner resolved the handoff"), stdout)
    assert.ok(stdout.includes("handoff transition:"), stdout)
    assert.ok(stdout.includes("before: status=in-progress"), stdout)
    assert.ok(stdout.includes("after:  status=needs-review"), stdout)
    assert.ok(stdout.includes("status: completed"), stdout)
    assert.ok(stdout.includes("final handoff: resolved"), stdout)
  })

  it("allows a Claude lane owner to edit and commit implementation work", async () => {
    const ownerRunner = path.join(tmpDir, "claude")
    await writeExecutable(ownerRunner, "#!/usr/bin/env node\n")
    await setRunnerConfig(tmpDir, [`"OwnerBot" = "${ownerRunner}"`, `"ReviewBot" = "notify"`])
    await runBtrain(
      [
        "handoff", "claim", "--repo", tmpDir,
        "--task", "Claude implementation",
        "--owner", "OwnerBot",
        "--reviewer", "ReviewBot",
      ],
      tmpDir,
    )

    const { stdout, code } = await runBtrain(
      ["loop", "--repo", tmpDir, "--dry-run"],
      tmpDir,
    )

    assert.equal(code, 0, stdout)
    assert.match(stdout, /--tools=Read,Grep,Glob,Bash,Edit,Write/)
    assert.match(stdout, /--allowedTools=.*\bEdit\b/)
    assert.match(stdout, /--allowedTools=.*\bWrite\b/)
    assert.match(stdout, /Bash\(rtk git commit \*\)/)

    await runBtrain(
      [
        "handoff", "resolve", "--repo", tmpDir,
        "--summary", "Clean up owner permission test",
        "--actor", "OwnerBot",
      ],
      tmpDir,
    )
  })

  it("streams Claude progress events while the runner is still working", async () => {
    const ownerRunner = path.join(tmpDir, "owner-notify.js")
    const reviewerRunner = path.join(tmpDir, "claude")

    await writeExecutable(
      ownerRunner,
      `#!/usr/bin/env node
const fs = require("node:fs")
const handoffPath = ".claude/collab/HANDOFF_A.md"
const content = fs.readFileSync(handoffPath, "utf8")
const updated = content
  .replace("Status: in-progress", "Status: needs-review")
  .replace(/Last Updated: .*$/, "Last Updated: OwnerBot 2026-03-15T12:00:01.500Z")
fs.writeFileSync(handoffPath, updated)
`,
    )

    await writeExecutable(
      reviewerRunner,
      `#!/usr/bin/env node
const fs = require("node:fs")

function emit(event) {
  process.stdout.write(JSON.stringify(event) + "\\n")
}

emit({
  type: "system",
  subtype: "init",
  model: "claude-sonnet-4-6",
  permissionMode: "bypassPermissions",
})
emit({
  type: "assistant",
  message: {
    content: [
      {
        type: "tool_use",
        name: "Bash",
        input: { command: "git status --short" },
      },
    ],
  },
})
emit({
  type: "user",
  tool_use_result: {
    stdout: "M src/brain_train/core.mjs",
    stderr: "",
    interrupted: false,
    isImage: false,
    noOutputExpected: false,
  },
})
emit({
  type: "assistant",
  message: {
    content: [
      {
        type: "text",
        text: "Review finished.",
      },
    ],
  },
})

const handoffPath = ".claude/collab/HANDOFF_A.md"
const content = fs.readFileSync(handoffPath, "utf8")
const updated = content
  .replace("Status: needs-review", "Status: resolved")
  .replace(/Last Updated: .*$/, "Last Updated: ReviewBot 2026-03-15T12:00:02.000Z")
fs.writeFileSync(handoffPath, updated)

emit({
  type: "result",
  subtype: "success",
  is_error: false,
  duration_ms: 42,
  result: "Review finished.",
})
`,
    )

    await setRunnerConfig(tmpDir, [`"OwnerBot" = "${ownerRunner}"`, `"ReviewBot" = "${reviewerRunner}"`])
    await runBtrain(
      ["handoff", "claim", "--repo", tmpDir, "--task", "Claude stream", "--owner", "OwnerBot", "--reviewer", "ReviewBot"],
      tmpDir,
    )
    await runBtrain(
      buildNeedsReviewArgs(tmpDir, { actor: "OwnerBot" }),
      tmpDir,
    )

    const { stdout, code } = await runBtrain(
      ["loop", "--repo", tmpDir, "--max-rounds", "2", "--timeout", "5", "--poll-interval", "0.05"],
      tmpDir,
    )

    assert.equal(code, 0)
    assert.ok(stdout.includes("--output-format stream-json"), stdout)
    assert.ok(stdout.includes("--tools=Read,Grep,Glob,Bash"), stdout)
    assert.doesNotMatch(stdout, /--tools=[^\s]*\b(?:Edit|Write)\b/)
    assert.ok(stdout.includes("--allowedTools="), stdout)
    assert.ok(stdout.includes("--allowedTools=Read,Grep,Glob,"), stdout)
    assert.ok(!stdout.includes("--allowedTools=Read Grep Glob "), stdout)
    assert.ok(stdout.includes("Bash(btrain handoff *)"), stdout)
    assert.ok(stdout.includes("Bash(rtk btrain review *)"), stdout)
    assert.ok(stdout.includes("Bash(rtk git diff *)"), stdout)
    assert.ok(stdout.includes("Bash(gh pr view *)"), stdout)
    assert.ok(stdout.includes("Bash(gh pr diff *)"), stdout)
    assert.ok(stdout.includes("Bash(gh pr checks *)"), stdout)
    assert.ok(stdout.includes("Bash(rtk gh pr view *)"), stdout)
    assert.ok(stdout.includes("Bash(rtk gh pr diff *)"), stdout)
    assert.ok(stdout.includes("Bash(rtk gh pr checks *)"), stdout)
    assert.ok(stdout.includes("Bash(npm test *)"), stdout)
    assert.ok(stdout.includes("Bash(node --test *)"), stdout)
    assert.doesNotMatch(stdout, /Bash\([^)]*:\*\)/)
    // Bounded at the flag's own value: a reviewer's turn also carries
    // `--disallowedTools=Edit,...`, which an unbounded `.*` would run into.
    assert.doesNotMatch(stdout, /--allowedTools=[^"]*\bEdit\b/)
    assert.match(stdout, /--disallowedTools=[^"]*\bEdit\b/)
    assert.ok(stdout.includes("agent progress:"), stdout)
    assert.ok(stdout.includes("tool Bash: git status --short"), stdout)
    assert.ok(stdout.includes("tool result: M src/brain_train/core.mjs"), stdout)
    assert.ok(stdout.includes("Review finished."), stdout)
    assert.ok(stdout.includes("final handoff: resolved"), stdout)
  })

  it("streams Codex progress events while the runner is still working", async () => {
    const ownerRunner = path.join(tmpDir, "codex")

    await writeExecutable(
      ownerRunner,
      `#!/usr/bin/env node
const fs = require("node:fs")

function emit(event) {
  process.stdout.write(JSON.stringify(event) + "\\n")
}

emit({ type: "thread.started", thread_id: "thread_123" })
emit({ type: "turn.started" })
emit({
  type: "item.completed",
  item: {
    id: "item_0",
    type: "agent_message",
    text: "Checking the handoff state first.",
  },
})
emit({
  type: "item.started",
  item: {
    id: "item_1",
    type: "command_execution",
    command: "/bin/zsh -lc 'git status --short'",
    aggregated_output: "",
    exit_code: null,
    status: "in_progress",
  },
})
emit({
  type: "item.completed",
  item: {
    id: "item_1",
    type: "command_execution",
    command: "/bin/zsh -lc 'git status --short'",
    aggregated_output: "M src/brain_train/core.mjs\\n",
    exit_code: 0,
    status: "completed",
  },
})

const handoffPath = ".claude/collab/HANDOFF_A.md"
const content = fs.readFileSync(handoffPath, "utf8")
const updated = content
  .replace("Status: in-progress", "Status: resolved")
  .replace(/Last Updated: .*$/, "Last Updated: OwnerBot 2026-03-15T12:00:03.000Z")
fs.writeFileSync(handoffPath, updated)

emit({
  type: "item.completed",
  item: {
    id: "item_2",
    type: "agent_message",
    text: "Done.",
  },
})
emit({
  type: "turn.completed",
  usage: {
    input_tokens: 1,
    cached_input_tokens: 0,
    output_tokens: 1,
  },
})
`,
    )

    await setRunnerConfig(tmpDir, [`"OwnerBot" = "${ownerRunner}"`, `"ReviewBot" = "notify"`])
    await runBtrain(
      ["handoff", "claim", "--repo", tmpDir, "--task", "Codex stream", "--owner", "OwnerBot", "--reviewer", "ReviewBot"],
      tmpDir,
    )

    const { stdout, code } = await runBtrain(
      ["loop", "--repo", tmpDir, "--max-rounds", "2", "--timeout", "5", "--poll-interval", "0.05"],
      tmpDir,
    )

    assert.equal(code, 0)
    assert.ok(stdout.includes("exec --json -C"), stdout)
    assert.ok(stdout.includes("agent progress:"), stdout)
    assert.ok(stdout.includes("Checking the handoff state first."), stdout)
    assert.ok(stdout.includes("command: git status --short"), stdout)
    assert.ok(stdout.includes("command result: M src/brain_train/core.mjs"), stdout)
    assert.ok(stdout.includes("Done."), stdout)
    assert.ok(stdout.includes("final handoff: resolved"), stdout)
    assert.ok(!stdout.includes("agent stdout (unparsed):"), stdout)
  })

  it("stops when max rounds is exceeded", async () => {
    const ownerRunner = path.join(tmpDir, "owner-loop.js")
    const reviewerRunner = path.join(tmpDir, "reviewer-loop.js")

    await writeExecutable(
      ownerRunner,
      `#!/usr/bin/env node
const fs = require("node:fs")
const handoffPath = ".claude/collab/HANDOFF_A.md"
const content = fs.readFileSync(handoffPath, "utf8")
const updated = content
  .replace("Status: in-progress", "Status: needs-review")
  .replace(/Last Updated: .*$/, "Last Updated: OwnerBot 2026-03-15T12:00:02.000Z")
fs.writeFileSync(handoffPath, updated)
`,
    )

    await writeExecutable(
      reviewerRunner,
      `#!/usr/bin/env node
const fs = require("node:fs")
const handoffPath = ".claude/collab/HANDOFF_A.md"
const content = fs.readFileSync(handoffPath, "utf8")
const updated = content
  .replace("Status: needs-review", "Status: in-progress")
  .replace(/Last Updated: .*$/, "Last Updated: ReviewBot 2026-03-15T12:00:03.000Z")
fs.writeFileSync(handoffPath, updated)
`,
    )

    await setRunnerConfig(tmpDir, [`"OwnerBot" = "${ownerRunner}"`, `"ReviewBot" = "${reviewerRunner}"`, "[agents.labs]", 'OwnerBot = "openai"', 'ReviewBot = "anthropic"'])
    await runBtrain(
      ["handoff", "claim", "--repo", tmpDir, "--task", "Loop guardrail", "--owner", "OwnerBot", "--reviewer", "ReviewBot"],
      tmpDir,
    )

    const { stdout, code } = await runBtrain(
      ["loop", "--repo", tmpDir, "--max-rounds", "2", "--timeout", "5", "--poll-interval", "0.05"],
      tmpDir,
    )

    assert.equal(code, 1)
    assert.ok(stdout.includes("selected agent:"), stdout)
    assert.ok(stdout.includes("runner selection:"), stdout)
    assert.ok(stdout.includes("status: max-rounds-exceeded"), stdout)
    assert.ok(stdout.includes("reason: Reached max rounds (2)"), stdout)
  })

  it("exits immediately when the handoff is already resolved", async () => {
    await runBtrain(
      ["handoff", "claim", "--repo", tmpDir, "--task", "Already done", "--owner", "OwnerBot", "--reviewer", "ReviewBot"],
      tmpDir,
    )
    await runBtrain(
      ["handoff", "resolve", "--repo", tmpDir, "--summary", "Done already", "--actor", "ReviewBot"],
      tmpDir,
    )

    const { stdout, code } = await runBtrain(["loop", "--repo", tmpDir], tmpDir)

    assert.equal(code, 0)
    assert.ok(stdout.includes("loop exit: handoff already resolved"), stdout)
    assert.ok(stdout.includes("status: noop"), stdout)
    assert.ok(stdout.includes("final handoff: resolved"), stdout)
  })
})

describe("btrain loop lane-scoped dispatch", () => {
  async function makeLaneRepo() {
    const repoDir = await makeTmpDir()
    const { execFile } = await import("node:child_process")
    const { promisify } = await import("node:util")
    const exec = promisify(execFile)
    await exec("git", ["init", repoDir])
    await runBtrain(["init", repoDir], repoDir)
    await fs.mkdir(path.join(repoDir, "src"), { recursive: true })
    await fs.writeFile(path.join(repoDir, "src", "lane-a.ts"), "export const laneA = true\n", "utf8")
    await fs.writeFile(path.join(repoDir, "src", "lane-b.ts"), "export const laneB = true\n", "utf8")
    return repoDir
  }

  async function claimTwoLanes(repoDir) {
    let result = await runBtrain(
      [
        "handoff",
        "claim",
        "--repo",
        repoDir,
        "--lane",
        "a",
        "--task",
        "Default lane task",
        "--owner",
        "OwnerA",
        "--reviewer",
        "ReviewerA",
        "--files",
        "src/lane-a.ts",
      ],
      repoDir,
      { BTRAIN_AGENT: "OwnerA" },
    )
    assert.equal(result.code, 0, result.stderr)

    result = await runBtrain(
      [
        "handoff",
        "claim",
        "--repo",
        repoDir,
        "--lane",
        "b",
        "--task",
        "Target lane task",
        "--owner",
        "OwnerB",
        "--reviewer",
        "ReviewerB",
        "--files",
        "src/lane-b.ts",
      ],
      repoDir,
      { BTRAIN_AGENT: "OwnerB" },
    )
    assert.equal(result.code, 0, result.stderr)
  }

  it("uses --lane for state selection and dry-run dispatch", async () => {
    const repoDir = await makeLaneRepo()
    try {
      await claimTwoLanes(repoDir)
      await setRunnerConfig(repoDir, ['"OwnerA" = "notify"', '"ownerb" = "claude -p"'])

      const unscoped = await runBtrain(["loop", "--repo", repoDir, "--dry-run"], repoDir)
      assert.notEqual(unscoped.code, 0)
      assert.match(unscoped.stderr, /requires --lane when \[lanes\] is enabled/)

      const { stdout, code } = await runBtrain(
        ["loop", "--repo", repoDir, "--lane", "b", "--dry-run"],
        repoDir,
      )

      assert.equal(code, 0, stdout)
      assert.match(stdout, /handoff file: .*HANDOFF_B\.md/)
      assert.match(stdout, /task: Target lane task/)
      assert.match(stdout, /selected agent:\s+OwnerB/)
      assert.match(stdout, /configured value: claude -p/)
      assert.match(stdout, /lane: b/)
      assert.doesNotMatch(stdout, /task: Default lane task/)
    } finally {
      await rmDir(repoDir)
    }
  })

  it("dispatches the assigned repair owner for repair-needed lanes", async () => {
    const repoDir = await makeLaneRepo()
    try {
      await claimTwoLanes(repoDir)
      await setRunnerConfig(repoDir, ['"OwnerA" = "notify"', '"OwnerB" = "notify"'])
      const repair = await runBtrain(
        [
          "handoff",
          "update",
          "--repo",
          repoDir,
          "--lane",
          "b",
          "--status",
          "repair-needed",
          "--reason-code",
          "state-conflict",
          "--actor",
          "OwnerB",
        ],
        repoDir,
        { BTRAIN_AGENT: "OwnerB" },
      )
      assert.equal(repair.code, 0, repair.stderr)

      const { stdout, code } = await runBtrain(
        ["loop", "--repo", repoDir, "--lane", "b", "--dry-run"],
        repoDir,
      )

      assert.equal(code, 0, stdout)
      assert.match(stdout, /current handoff: status=repair-needed/)
      assert.match(stdout, /selected agent:\s+OwnerB/)
      assert.match(stdout, /repair owner acts next/)
    } finally {
      await rmDir(repoDir)
    }
  })

  it("gives concurrent lane reviews distinct artifact ids", () => {
    const sameInstant = new Date("2026-07-27T12:00:00.000Z")
    const laneA = buildReviewArtifactId("parallel", sameInstant, "a")
    const laneB = buildReviewArtifactId("parallel", sameInstant, "b")
    assert.notEqual(laneA, laneB, "two lanes reviewing in the same second must not share report paths")
    assert.match(laneA, /review-.*-parallel/)
  })

  it("rejects repo-wide administrative mutations from a lane-locked runner", async () => {
    const repoDir = await makeLaneRepo()
    try {
      await claimTwoLanes(repoDir)
      const scopedEnv = {
        BTRAIN_AGENT: "OwnerB",
        BRAIN_TRAIN_AGENT: "OwnerB",
        BTRAIN_LANE: "b",
        BTRAIN_LANE_LOCKED: "1",
      }

      for (const args of [
        ["agents", "set", "--repo", repoDir, "--agent", "OwnerA", "--agent", "OwnerB"],
        ["init", repoDir],
        ["sync-skills", "--repo", repoDir],
        ["sync-templates", "--repo", repoDir],
        ["hooks", "--repo", repoDir],
        ["override", "grant", "--action", "push", "--requested-by", "OwnerB", "--confirmed-by", "human", "--reason", "test"],
        ["repos", "remove", repoDir],
        ["register", repoDir],
        ["hcleanup", "--repo", repoDir],
      ]) {
        const result = await runBtrain(args, repoDir, scopedEnv)
        assert.notEqual(result.code, 0, `lane-locked ${args[0]} must be rejected`)
        assert.match(result.stderr, /lane-locked/i, `lane-locked ${args[0]} must explain the refusal`)
      }

      const repair = await runBtrain(["doctor", "--repo", repoDir, "--repair"], repoDir, scopedEnv)
      assert.notEqual(repair.code, 0, "lane-locked doctor --repair must be rejected")
      assert.match(repair.stderr, /refusing repo-wide doctor --repair/)

      const reviewStatus = await runBtrain(["review", "status", "--repo", repoDir], repoDir, scopedEnv)
      assert.notEqual(reviewStatus.code, 0, "lane-locked review status must be rejected")
      assert.match(reviewStatus.stderr, /lane-locked/i, "review status reads repo-wide review artifacts")

      const grant = await runBtrain(
        [
          "override", "grant", "--repo", repoDir, "--action", "needs-review", "--lane", "a",
          "--requested-by", "OwnerA", "--confirmed-by", "human", "--reason", "scope test",
        ],
        repoDir,
      )
      assert.equal(grant.code, 0, grant.stderr)
      const scopedStatusJson = await runBtrain(["status", "--repo", repoDir, "--json"], repoDir, scopedEnv)
      assert.equal(scopedStatusJson.code, 0, scopedStatusJson.stderr)
      const [scopedRepo] = JSON.parse(scopedStatusJson.stdout)
      assert.deepEqual(
        (scopedRepo.overrides || []).filter((record) => (record.laneId || "") !== "b"),
        [],
        "lane-locked status must not expose other lanes' override records",
      )

      const otherRepo = await makeLaneRepo()
      try {
        const crossRepo = await runBtrain(
          ["handoff", "--repo", otherRepo],
          repoDir,
          { ...scopedEnv, BTRAIN_REPO: path.resolve(repoDir) },
        )
        assert.notEqual(crossRepo.code, 0, "lane-locked runners must not target another repository")
        assert.match(crossRepo.stderr, /pinned to/)
      } finally {
        await rmDir(otherRepo)
      }

      const linkPr = await runBtrain(
        ["handoff", "update", "--repo", repoDir, "--pr", "10", "--actor", "OwnerB"],
        repoDir,
        scopedEnv,
      )
      assert.equal(linkPr.code, 0, linkPr.stderr)
      const foreignPr = await runBtrain(["pr", "status", "--repo", repoDir, "--pr", "11"], repoDir, scopedEnv)
      assert.notEqual(foreignPr.code, 0, "lane-locked pr commands must not target another lane's PR")
      assert.match(foreignPr.stderr, /refusing --pr 11/)

      const foreignPull = await runBtrain(
        ["handoff", "pull-pr", "--repo", repoDir, "--pr", "11"],
        repoDir,
        scopedEnv,
      )
      assert.notEqual(foreignPull.code, 0, "lane-locked pull-pr must not target another lane's PR")
      assert.match(foreignPull.stderr, /refusing --pr 11/)

      const readOnlyDoctor = await runBtrain(["doctor", "--repo", repoDir], repoDir, scopedEnv)
      assert.doesNotMatch(
        readOnlyDoctor.stderr,
        /lane-locked/i,
        "read-only doctor diagnostics stay available in a lane-locked session",
      )
    } finally {
      await rmDir(repoDir)
    }
  })

  it("defaults child btrain commands to the locked loop lane", async () => {
    const repoDir = await makeLaneRepo()
    try {
      await claimTwoLanes(repoDir)
      const scopedEnv = {
        BTRAIN_AGENT: "OwnerB",
        BRAIN_TRAIN_AGENT: "OwnerB",
        BTRAIN_LANE: "b",
        BTRAIN_LANE_LOCKED: "1",
      }

      const scoped = await runBtrain(["handoff", "--repo", repoDir], repoDir, scopedEnv)
      assert.equal(scoped.code, 0, scoped.stderr)
      assert.match(scoped.stdout, /--- lane b ---/)
      assert.match(scoped.stdout, /task: Target lane task/)
      assert.doesNotMatch(scoped.stdout, /--- lane a ---/)

      const escaped = await runBtrain(
        ["handoff", "--repo", repoDir, "--lane", "a"],
        repoDir,
        scopedEnv,
      )
      assert.notEqual(escaped.code, 0)
      assert.match(escaped.stderr, /scoped to lane b; refusing explicit --lane a/)

      const scopedUpdate = await runBtrain(
        ["handoff", "update", "--repo", repoDir, "--next", "Lane B scoped update", "--actor", "OwnerB"],
        repoDir,
        scopedEnv,
      )
      assert.equal(scopedUpdate.code, 0, scopedUpdate.stderr)
      assert.match(scopedUpdate.stdout, /--- lane b ---/)
      assert.doesNotMatch(scopedUpdate.stdout, /--- lane a ---/)

      const newerOtherLane = await runBtrain(
        ["handoff", "update", "--repo", repoDir, "--lane", "a", "--next", "Newer lane A update", "--actor", "OwnerA"],
        repoDir,
        { BTRAIN_AGENT: "OwnerA" },
      )
      assert.equal(newerOtherLane.code, 0, newerOtherLane.stderr)

      const scopedStatus = await runBtrain(["status", "--repo", repoDir], repoDir, scopedEnv)
      assert.equal(scopedStatus.code, 0, scopedStatus.stderr)
      assert.match(scopedStatus.stdout, /lane b: in-progress — Target lane task/)
      assert.doesNotMatch(scopedStatus.stdout, /lane a:/)

      const scopedStatusJson = await runBtrain(["status", "--repo", repoDir, "--json"], repoDir, scopedEnv)
      assert.equal(scopedStatusJson.code, 0, scopedStatusJson.stderr)
      const [scopedRepoStatus] = JSON.parse(scopedStatusJson.stdout)
      assert.equal(scopedRepoStatus.current._laneId, "b")
      assert.equal(scopedRepoStatus.current.task, "Target lane task")

      const laneARepair = await runBtrain(
        [
          "handoff", "update", "--repo", repoDir, "--lane", "a",
          "--status", "repair-needed", "--reason-code", "state-conflict",
          "--reason-tag", "test", "--actor", "OwnerA",
        ],
        repoDir,
        { BTRAIN_AGENT: "OwnerA" },
      )
      assert.equal(laneARepair.code, 0, laneARepair.stderr)

      const scopedDoctor = await runBtrain(["doctor"], repoDir, scopedEnv)
      assert.equal(scopedDoctor.stderr, "")
      assert.match(scopedDoctor.stdout, new RegExp(repoDir.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&")))
      assert.doesNotMatch(scopedDoctor.stdout, /Lane a is `repair-needed`/)

      const scopedRepair = await runBtrain(
        ["doctor", "--repo", repoDir, "--repair"],
        repoDir,
        scopedEnv,
      )
      assert.notEqual(scopedRepair.code, 0)
      assert.match(scopedRepair.stderr, /scoped to lane b; refusing repo-wide doctor --repair/)

      const scopedLocks = await runBtrain(["locks", "--repo", repoDir], repoDir, scopedEnv)
      assert.equal(scopedLocks.code, 0, scopedLocks.stderr)
      assert.match(scopedLocks.stdout, /lane b: src\/lane-b\.ts/)
      assert.doesNotMatch(scopedLocks.stdout, /lane a: src\/lane-a\.ts/)

      const crossLaneRelease = await runBtrain(
        ["locks", "release", "--repo", repoDir, "--path", "src/lane-a.ts"],
        repoDir,
        scopedEnv,
      )
      assert.notEqual(crossLaneRelease.code, 0)
      assert.match(crossLaneRelease.stderr, /scoped to lane b; refusing to release a lock outside that lane/)

      // Releasing an active lane's own lock now requires the audited
      // force-release override (spec 002 v1.1.2 / spec 006 FR-2c/FR-2d).
      const unauditedOwnRelease = await runBtrain(
        ["locks", "release", "--repo", repoDir, "--path", "src/lane-b.ts"],
        repoDir,
        scopedEnv,
      )
      assert.notEqual(unauditedOwnRelease.code, 0)
      assert.match(unauditedOwnRelease.stderr, /force-release/)

      // The grant comes from an unscoped session: lane-locked runners cannot
      // self-grant overrides.
      const grantOwnRelease = await runBtrain(
        [
          "override", "grant", "--repo", repoDir,
          "--action", "force-release", "--lane", "b",
          "--requested-by", "OwnerB", "--confirmed-by", "human",
          "--reason", "test: audited own-lane lock release",
        ],
        repoDir,
      )
      assert.equal(grantOwnRelease.code, 0, grantOwnRelease.stderr)

      const ownLaneRelease = await runBtrain(
        ["locks", "release", "--repo", repoDir, "--path", "src/lane-b.ts"],
        repoDir,
        scopedEnv,
      )
      assert.equal(ownLaneRelease.code, 0, ownLaneRelease.stderr)
      assert.match(ownLaneRelease.stdout, /Released lock: src\/lane-b\.ts/)

      const unscopedLocks = await runBtrain(["locks", "--repo", repoDir], repoDir)
      assert.equal(unscopedLocks.code, 0, unscopedLocks.stderr)
      assert.match(unscopedLocks.stdout, /lane a: src\/lane-a\.ts/)
    } finally {
      await rmDir(repoDir)
    }
  })

  it("scopes parallel review state and pathspecs to the locked loop lane", async () => {
    const repoDir = await makeLaneRepo()
    try {
      await claimTwoLanes(repoDir)
      const reviewScript = path.join(repoDir, "capture-review.py")
      const capturePath = path.join(repoDir, "review-args.json")
      await fs.writeFile(
        reviewScript,
        `import json, pathlib, sys
args = sys.argv[1:]
pathlib.Path(args[args.index("--output") + 1]).write_text("# scoped review\\n")
pathlib.Path(${JSON.stringify(capturePath)}).write_text(json.dumps(args))
`,
        "utf8",
      )
      const configPath = path.join(repoDir, ".btrain", "project.toml")
      const config = await fs.readFile(configPath, "utf8")
      await fs.writeFile(
        configPath,
        config.replace("[reviews]", `[reviews]\nparallel_script = ${JSON.stringify(reviewScript)}`),
        "utf8",
      )

      const scopedReview = await runBtrain(
        ["review", "run", "--repo", repoDir, "--mode", "parallel"],
        repoDir,
        {
          BTRAIN_AGENT: "Reviewer",
          BRAIN_TRAIN_AGENT: "Reviewer",
          BTRAIN_LANE: "b",
          BTRAIN_LANE_LOCKED: "1",
        },
      )
      assert.equal(scopedReview.code, 0, scopedReview.stderr)

      const args = JSON.parse(await fs.readFile(capturePath, "utf8"))
      assert.ok(args.includes("--file"), JSON.stringify(args))
      assert.ok(args.includes("src/lane-b.ts"), JSON.stringify(args))
      assert.ok(!args.includes("src/lane-a.ts"), JSON.stringify(args))

      const reviewFiles = await fs.readdir(path.join(repoDir, ".btrain", "reviews"))
      const metadataPath = path.join(
        repoDir,
        ".btrain",
        "reviews",
        reviewFiles.find((entry) => entry.endsWith(".json")),
      )
      const metadata = JSON.parse(await fs.readFile(metadataPath, "utf8"))
      assert.equal(metadata.laneId, "b")
      assert.equal(metadata.task, "Target lane task")
    } finally {
      await rmDir(repoDir)
    }
  })

  it("pins child identity and lane scope and records a trace", async () => {
    const repoDir = await makeLaneRepo()
    try {
      await claimTwoLanes(repoDir)
      const runnerPath = path.join(repoDir, "scoped-runner.js")
      const capturePath = path.join(repoDir, "runner-env.json")
      await writeExecutable(
        runnerPath,
        `#!/usr/bin/env node
const fs = require("node:fs")
const path = require("node:path")
fs.writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify({
  agent: process.env.BTRAIN_AGENT,
  legacyAgent: process.env.BRAIN_TRAIN_AGENT,
  lane: process.env.BTRAIN_LANE,
  laneLocked: process.env.BTRAIN_LANE_LOCKED,
  repo: process.env.BTRAIN_REPO,
}), "utf8")
const handoffPath = path.join(".claude", "collab", "HANDOFF_" + process.env.BTRAIN_LANE.toUpperCase() + ".md")
const content = fs.readFileSync(handoffPath, "utf8")
fs.writeFileSync(handoffPath, content
  .replace("Status: in-progress", "Status: resolved")
  .replace(/Last Updated: .*$/, "Last Updated: OwnerB 2026-07-14T12:00:00.000Z"))
console.log("resolved scoped lane")
`,
      )
      await setRunnerConfig(repoDir, [`"OwnerA" = "notify"`, `"OwnerB" = "${runnerPath}"`])

      const { stdout, code } = await runBtrain(
        // Not a deadline test: the limit only has to outlast node's startup.
        ["loop", "--repo", repoDir, "--lane", "b", "--max-rounds", "1", "--timeout", "30"],
        repoDir,
      )

      assert.equal(code, 0, stdout)
      assert.match(stdout, /final handoff: resolved/)
      assert.deepEqual(JSON.parse(await fs.readFile(capturePath, "utf8")), {
        agent: "OwnerB",
        legacyAgent: "OwnerB",
        lane: "b",
        laneLocked: "1",
        repo: path.resolve(repoDir),
      })

      const traces = await readJsonLines(path.join(repoDir, ".btrain", "harness", "index.jsonl"))
      assert.equal(traces.length, 1)
      assert.equal(traces[0].kind, "loop-dispatch")
      assert.equal(traces[0].outcome, "pass")
    } finally {
      await rmDir(repoDir)
    }
  })

  it("treats a timed-out runner as successful when the scoped handoff already resolved", async () => {
    const repoDir = await makeLaneRepo()
    try {
      await claimTwoLanes(repoDir)
      const runnerPath = path.join(repoDir, "resolve-then-hang.js")
      await writeExecutable(
        runnerPath,
        `#!/usr/bin/env node
const fs = require("node:fs")
const path = require("node:path")
const handoffPath = path.join(".claude", "collab", "HANDOFF_" + process.env.BTRAIN_LANE.toUpperCase() + ".md")
const content = fs.readFileSync(handoffPath, "utf8")
fs.writeFileSync(handoffPath, content
  .replace("Status: in-progress", "Status: resolved")
  .replace(/Last Updated: .*$/, "Last Updated: OwnerB 2026-07-14T12:00:01.000Z"))
setTimeout(() => {}, 20000)
`,
      )
      await setRunnerConfig(repoDir, [`"OwnerA" = "notify"`, `"OwnerB" = "${runnerPath}"`])

      const { stdout, code } = await runBtrain(
        ["loop", "--repo", repoDir, "--lane", "b", "--max-rounds", "1", "--timeout", "30"],
        repoDir,
        // The deadline passes once the runner has resolved the lane, however
        // long the runner took to start.
        {
          BTRAIN_TEST_JUMP_FILE: path.join(repoDir, ".claude", "collab", "HANDOFF_B.md"),
          BTRAIN_TEST_JUMP_TEXT: "Status: resolved",
          BTRAIN_TEST_JUMP_MS: "30000",
        },
        { nodeArgs: ["--import", CLOCK_JUMP_PRELOAD] },
      )

      assert.equal(code, 0, stdout)
      assert.match(stdout, /runner timed out after the handoff changed/)
      assert.match(stdout, /status: completed/)
      assert.match(stdout, /final handoff: resolved/)

      const traces = await readJsonLines(path.join(repoDir, ".btrain", "harness", "index.jsonl"))
      assert.equal(traces.length, 1)
      assert.equal(traces[0].outcome, "pass")
    } finally {
      await rmDir(repoDir)
    }
  })
})

describe("btrain push", () => {
  let tmpDir

  before(async () => {
    tmpDir = await makeTmpDir()
    const { execFile } = await import("node:child_process")
    const { promisify } = await import("node:util")
    const exec = promisify(execFile)
    await exec("git", ["init", tmpDir])
    await runBtrain(["init", tmpDir], tmpDir)
    await disableLanes(tmpDir)
  })

  after(async () => {
    await rmDir(tmpDir)
  })

  it("rejects the removed push command", async () => {
    const { stdout, stderr, code } = await runBtrain(
      ["push", "OwnerBot", "--repo", tmpDir, "--prompt", "check lane e"],
      tmpDir,
    )

    const output = `${stdout}\n${stderr}`
    assert.equal(code, 1, output)
    assert.ok(
      output.includes("`btrain push` has been removed."),
      output,
    )
  })

  it("uses the configured active harness profile prompt for runPush", async () => {
    const ownerRunner = path.join(tmpDir, "owner-push-prompt.js")
    const capturedPromptPath = path.join(tmpDir, "owner-push-prompt.txt")
    const harnessDir = path.join(tmpDir, ".btrain", "harness", "profiles")
    const events = []

    await fs.mkdir(harnessDir, { recursive: true })
    await fs.writeFile(
      path.join(harnessDir, "brief.json"),
      JSON.stringify(
        {
          id: "brief",
          loop: {
            dispatchPrompt: "brief-bth",
          },
        },
        null,
        2,
      ),
      "utf8",
    )
    await setActiveHarnessProfile(tmpDir, "brief")

    await writeExecutable(
      ownerRunner,
      `#!/usr/bin/env node
const fs = require("node:fs")
fs.writeFileSync(${JSON.stringify(capturedPromptPath)}, process.argv.slice(2).join("\\n"), "utf8")
console.log("captured push prompt")
`,
    )

    await setRunnerConfig(tmpDir, [`"OwnerBot" = "${ownerRunner}"`])

    const result = await runPush("OwnerBot", {
      repoRoot: tmpDir,
      onEvent: (line) => events.push(line),
    })

    assert.equal(result.status, "completed")
    assert.equal(result.exitCode, 0)
    assert.ok(events.some((line) => line.includes("push: dispatching OwnerBot via CLI runner:")), events.join("\n"))
    assert.ok(events.includes("captured push prompt"), events.join("\n"))

    const capturedPrompt = await fs.readFile(capturedPromptPath, "utf8")
    assert.equal(capturedPrompt.trim(), "brief-bth")
  })
})

describe("managed pre-push hook", () => {
  let tmpDir
  let remoteDir
  let btrainBinDir

  before(async () => {
    tmpDir = await makeTmpDir()
    remoteDir = await makeTmpDir()
    const { execFile } = await import("node:child_process")
    const { promisify } = await import("node:util")
    const exec = promisify(execFile)
    await exec("git", ["init", tmpDir])
    await exec("git", ["init", "--bare", remoteDir])
    await configureGitIdentity(tmpDir)
    btrainBinDir = await setupBtrainShim(tmpDir)
    await runBtrain(["init", tmpDir, "--hooks"], tmpDir)
    await disableLanes(tmpDir)
    await runGit(["add", "."], tmpDir)
    await runGit(["commit", "-m", "Initial commit"], tmpDir)
    await runGit(["remote", "add", "origin", remoteDir], tmpDir)
    await runBtrain(
      ["handoff", "claim", "--repo", tmpDir, "--task", "Guarded push", "--owner", "OwnerBot", "--reviewer", "ReviewBot"],
      tmpDir,
    )
    await fs.appendFile(path.join(tmpDir, "README.md"), "\nPush guard work\n", "utf8")
    await runGit(["add", "README.md"], tmpDir)
    await runGit(["commit", "-m", "Guarded change"], tmpDir)
  })

  after(async () => {
    await rmDir(tmpDir)
    await rmDir(remoteDir)
  })

  it("blocks pushes while unresolved handoff state is active", async () => {
    const { stdout, stderr, code } = await runGit(["push", "origin", "HEAD:main"], tmpDir)
    const output = `${stdout}\n${stderr}`

    assert.notEqual(code, 0, output)
    assert.match(output, /blocked push/i)
    assert.match(output, /HANDOFF_A\.md: in-progress/)
  })

  it("allows a single push after a human-confirmed audited override", async () => {
    const grantResult = await runBtrain(
      [
        "override",
        "grant",
        "--repo",
        tmpDir,
        "--action",
        "push",
        "--requested-by",
        "OwnerBot",
        "--confirmed-by",
        "HumanOperator",
        "--reason",
        "Emergency push while the handoff is still unresolved.",
      ],
      tmpDir,
    )
    assert.equal(grantResult.code, 0, grantResult.stderr)

    let pushResult = await runGit(
      ["push", "origin", "HEAD:main"],
      tmpDir,
      { PATH: `${btrainBinDir}:${process.env.PATH || ""}` },
    )
    let output = `${pushResult.stdout}\n${pushResult.stderr}`
    assert.equal(pushResult.code, 0, output)
    assert.match(output, /allowing one push due to a human-confirmed audited override/i)

    await fs.appendFile(path.join(tmpDir, "README.md"), "\nSecond guarded push\n", "utf8")
    await runGit(["add", "README.md"], tmpDir)
    await runGit(["commit", "-m", "Second guarded change"], tmpDir)

    pushResult = await runGit(
      ["push", "origin", "HEAD:main"],
      tmpDir,
      { PATH: `${btrainBinDir}:${process.env.PATH || ""}` },
    )
    output = `${pushResult.stdout}\n${pushResult.stderr}`
    assert.notEqual(pushResult.code, 0, output)
    assert.match(output, /blocked push/i)

    const overrides = await runBtrain(["override", "list", "--repo", tmpDir], tmpDir)
    assert.equal(overrides.code, 0, overrides.stderr)
    assert.ok(overrides.stdout.includes("No active overrides."), overrides.stdout)

    const events = await readJsonLines(path.join(tmpDir, ".btrain", "events", "repo.jsonl"))
    assert.ok(events.some((event) => event.type === "override-granted"), events.map((event) => event.type).join(", "))
    assert.ok(events.some((event) => event.type === "override-consumed"), events.map((event) => event.type).join(", "))
  })
})

describe("managed pre-push hook scoped to lane locks", () => {
  // Spec 006 FR-2b: block pushes *containing* unresolved lane-owned work,
  // not every push while some lane is active.
  let tmpDir
  let remoteDir
  let pushEnv

  async function commitChange(relPath, line, message) {
    await fs.appendFile(path.join(tmpDir, relPath), `${line}\n`, "utf8")
    await runGit(["add", relPath], tmpDir)
    const result = await runGit(["commit", "-m", message], tmpDir, { BTRAIN_AGENT: "OwnerBot" })
    assert.equal(result.code, 0, `${result.stdout}\n${result.stderr}`)
  }

  async function push(args) {
    const result = await runGit(["push", "origin", ...args], tmpDir, pushEnv)
    return { ...result, output: `${result.stdout}\n${result.stderr}` }
  }

  before(async () => {
    tmpDir = await makeTmpDir()
    remoteDir = await makeTmpDir()
    const { execFile } = await import("node:child_process")
    const { promisify } = await import("node:util")
    const exec = promisify(execFile)
    await exec("git", ["init", "-b", "main", tmpDir])
    await exec("git", ["init", "--bare", remoteDir])
    await configureGitIdentity(tmpDir)
    const btrainBinDir = await setupBtrainShim(tmpDir)
    pushEnv = { PATH: `${btrainBinDir}:${process.env.PATH || ""}` }
    await runBtrain(["init", tmpDir, "--hooks"], tmpDir)
    await enableLanes(tmpDir)
    await runBtrain(["init", tmpDir, "--hooks"], tmpDir)
    await fs.mkdir(path.join(tmpDir, "src", "auth"), { recursive: true })
    await fs.mkdir(path.join(tmpDir, "src", "scoring"), { recursive: true })
    await fs.writeFile(path.join(tmpDir, "src", "auth", "guard.ts"), "export const guard = true\n", "utf8")
    await fs.writeFile(path.join(tmpDir, "src", "scoring", "score.ts"), "export const score = 1\n", "utf8")
    await fs.appendFile(path.join(tmpDir, ".gitignore"), "btrain-bin/\n", "utf8")
    await runGit(["add", "."], tmpDir)
    await runGit(["commit", "-m", "Initial commit"], tmpDir)
    await runGit(["remote", "add", "origin", remoteDir], tmpDir)
    const initialPush = await push(["main"])
    assert.equal(initialPush.code, 0, initialPush.output)

    const claim = await runBtrain(
      [
        "handoff", "claim", "--repo", tmpDir, "--lane", "a", "--task", "Auth work",
        "--owner", "OwnerBot", "--reviewer", "ReviewBot", "--files", "src/auth/",
      ],
      tmpDir,
    )
    assert.equal(claim.code, 0, claim.stderr)
  })

  after(async () => {
    await rmDir(tmpDir)
    await rmDir(remoteDir)
  })

  it("allows a push whose new commits touch no locked file", async () => {
    await commitChange("src/scoring/score.ts", "export const nextScore = 2", "Scoring change")
    const result = await push(["main"])
    assert.equal(result.code, 0, result.output)
  })

  it("allows a new branch whose commits beyond the remote touch no locked file", async () => {
    await commitChange("src/scoring/score.ts", "export const branchScore = 3", "Scoring branch change")
    const result = await push(["HEAD:refs/heads/scoring-feature"])
    assert.equal(result.code, 0, result.output)
  })

  it("allows deleting a remote branch", async () => {
    const result = await push([":refs/heads/scoring-feature"])
    assert.equal(result.code, 0, result.output)
  })

  it("blocks a push whose new commits touch a locked file and names the lane and file", async () => {
    await commitChange("src/auth/guard.ts", "export const stricterGuard = true", "Auth change")
    try {
      const result = await push(["HEAD:refs/heads/auth-feature"])
      assert.notEqual(result.code, 0, result.output)
      assert.match(result.output, /blocked push/i)
      assert.match(result.output, /HANDOFF_A\.md: in-progress/)
      assert.match(result.output, /src\/auth\/guard\.ts/)
      assert.doesNotMatch(result.output, /src\/scoring\/score\.ts/)
    } finally {
      await runGit(["reset", "--hard", "HEAD~1"], tmpDir)
    }
  })

  it("blocks pushing locked-file commits into another branch even when a remote branch already has them", async () => {
    // Commits already on origin/feat must still count when they are pushed
    // into main: the target branch lacks them.
    await runGit(["checkout", "-b", "feat"], tmpDir)
    await commitChange("src/auth/guard.ts", "export const featGuard = true", "Auth change on feat")
    const grant = await runBtrain(
      [
        "override", "grant", "--repo", tmpDir, "--action", "push", "--requested-by", "OwnerBot",
        "--confirmed-by", "HumanOperator", "--reason", "Seed a remote branch that holds lane work.",
      ],
      tmpDir,
    )
    assert.equal(grant.code, 0, grant.stderr)
    const seeded = await push(["feat"])
    assert.equal(seeded.code, 0, seeded.output)
    try {
      const result = await push(["feat:main"])
      assert.notEqual(result.code, 0, result.output)
      assert.match(result.output, /src\/auth\/guard\.ts/)
    } finally {
      await runGit(["checkout", "main"], tmpDir)
    }
  })

  it("blocks a merge commit whose own changes touch a locked file", async () => {
    await runGit(["checkout", "-b", "scoring-side"], tmpDir)
    await commitChange("src/scoring/score.ts", "export const sideScore = 4", "Scoring side change")
    await runGit(["checkout", "main"], tmpDir)
    const merge = await runGit(["merge", "--no-ff", "--no-commit", "scoring-side"], tmpDir)
    assert.equal(merge.code, 0, `${merge.stdout}\n${merge.stderr}`)
    await fs.appendFile(path.join(tmpDir, "src", "auth", "guard.ts"), "export const mergeEdit = true\n", "utf8")
    await runGit(["add", "src/auth/guard.ts"], tmpDir)
    const commit = await runGit(["commit", "--no-verify", "-m", "Merge with an auth edit"], tmpDir)
    assert.equal(commit.code, 0, `${commit.stdout}\n${commit.stderr}`)
    try {
      const result = await push(["HEAD:refs/heads/merge-feature"])
      assert.notEqual(result.code, 0, result.output)
      assert.match(result.output, /src\/auth\/guard\.ts/)
    } finally {
      await runGit(["reset", "--hard", "HEAD~1"], tmpDir)
    }
  })

  it("matches locked paths with non-ASCII names", async () => {
    await fs.writeFile(path.join(tmpDir, "src", "auth", "café.ts"), "export const cafe = true\n", "utf8")
    await runGit(["add", "src/auth/café.ts"], tmpDir)
    await runGit(["commit", "--no-verify", "-m", "Add café"], tmpDir)
    try {
      const result = await push(["HEAD:refs/heads/cafe-feature"])
      assert.notEqual(result.code, 0, result.output)
      assert.match(result.output, /src\/auth\/café\.ts/)
    } finally {
      await runGit(["reset", "--hard", "HEAD~1"], tmpDir)
    }
  })

  it("blocks a push that renames a file out of a locked directory", async () => {
    await runGit(["mv", "src/auth/guard.ts", "src/guard.ts"], tmpDir)
    await runGit(["commit", "-m", "Move guard"], tmpDir, { BTRAIN_AGENT: "OwnerBot" })
    try {
      const result = await push(["HEAD:refs/heads/move-feature"])
      assert.notEqual(result.code, 0, result.output)
      assert.match(result.output, /src\/auth\/guard\.ts/)
    } finally {
      await runGit(["reset", "--hard", "HEAD~1"], tmpDir)
    }
  })

  it("matches locked paths that git C-quotes even with core.quotePath=false", async () => {
    const name = 'a"b\\c\td.ts'
    await fs.writeFile(path.join(tmpDir, "src", "auth", name), "export const odd = true\n", "utf8")
    await runGit(["add", "--", `src/auth/${name}`], tmpDir)
    await runGit(["commit", "--no-verify", "-m", "Add oddly named auth file"], tmpDir)
    try {
      const result = await push(["HEAD:refs/heads/odd-feature"])
      assert.notEqual(result.code, 0, result.output)
      assert.ok(result.output.includes(`src/auth/${name}`), result.output)
    } finally {
      await runGit(["reset", "--hard", "HEAD~1"], tmpDir)
    }
  })

  it("does not treat an unrelated remote's branches as the destination's history", async () => {
    // origin/feat holds a locked-file commit (seeded above). Pushing feat to a
    // different URL must still count it: that destination has never seen it.
    const otherRemote = await makeTmpDir()
    try {
      const { execFile } = await import("node:child_process")
      const { promisify } = await import("node:util")
      await promisify(execFile)("git", ["init", "--bare", otherRemote])
      const result = await runGit(["push", otherRemote, "feat:refs/heads/copy"], tmpDir, pushEnv)
      const output = `${result.stdout}\n${result.stderr}`
      assert.notEqual(result.code, 0, output)
      assert.match(output, /src\/auth\/guard\.ts/)
    } finally {
      await rmDir(otherRemote)
    }
  })

  it("counts lane commits copied to a new branch even when a cached remote branch has them", async () => {
    // origin/feat may be stale (deleted or force-updated on the server since
    // the last fetch), so only the remote's base branch vouches for commits.
    const result = await push(["feat:refs/heads/feat-copy"])
    assert.notEqual(result.code, 0, result.output)
    assert.match(result.output, /src\/auth\/guard\.ts/)
  })

  it("blocks when it cannot list the pushed commits while a lane is unresolved", async () => {
    // A guard that fails open is no guard: if git log errors, nothing shows
    // the push is clear of the lane's locks.
    const { spawnSync } = await import("node:child_process")
    const hook = path.join(tmpDir, ".git", "hooks", "pre-push")
    const result = spawnSync("sh", [hook, "origin", remoteDir], {
      cwd: tmpDir,
      input: `refs/heads/ghost ${"1".repeat(40)} refs/heads/ghost ${"0".repeat(40)}\n`,
      encoding: "utf8",
      env: { ...withoutLaneScope(), ...pushEnv },
    })
    const output = `${result.stdout}\n${result.stderr}`
    assert.notEqual(result.status, 0, output)
    assert.match(output, /blocked push/i)
    assert.match(output, /could not list/i)
    assert.match(output, /refs\/heads\/ghost/)
  })

  it("allows updating a pushed branch with main even when main gained a locked-file commit", async () => {
    // Commits the remote base branch already has are not this push's lane work.
    // `git init --bare` points HEAD at init.defaultBranch; when that is master
    // nobody pushed it, so this also covers the fallback to the remote's main.
    // The final push goes by URL: the base comes from the destination's live
    // refs, so no remote name is needed.
    await runGit(["checkout", "-b", "side-b", "main"], tmpDir)
    await commitChange("src/scoring/score.ts", "export const sideB = 5", "Side branch scoring change")
    const first = await push(["side-b"])
    assert.equal(first.code, 0, first.output)

    await runGit(["checkout", "main"], tmpDir)
    await commitChange("src/auth/guard.ts", "export const landedGuard = true", "Auth change landed on main")
    const grant = await runBtrain(
      [
        "override", "grant", "--repo", tmpDir, "--action", "push", "--requested-by", "OwnerBot",
        "--confirmed-by", "HumanOperator", "--reason", "Land a locked-file commit on main for the fixture.",
      ],
      tmpDir,
    )
    assert.equal(grant.code, 0, grant.stderr)
    const landed = await push(["main"])
    assert.equal(landed.code, 0, landed.output)

    await runGit(["checkout", "side-b"], tmpDir)
    const merge = await runGit(["merge", "--no-edit", "main"], tmpDir, { BTRAIN_AGENT: "OwnerBot" })
    assert.equal(merge.code, 0, `${merge.stdout}\n${merge.stderr}`)
    try {
      const result = await runGit(["push", remoteDir, "side-b"], tmpDir, pushEnv)
      assert.equal(result.code, 0, `${result.stdout}\n${result.stderr}`)
    } finally {
      await runGit(["checkout", "main"], tmpDir)
    }
  })

  it("counts a locked-file commit the remote's base branch lost even when the cached origin/main still has it", async () => {
    // The bare remote's main is reset by another clone with no local fetch, so
    // refs/remotes/origin/main is stale. The base must come from the remote's
    // live refs, or the locked commit is excluded and the push gets through.
    const pushedMain = await runGit(["rev-parse", "main"], tmpDir)
    const beforeLanded = await runGit(["rev-parse", "main~1"], tmpDir)
    const cached = await runGit(["rev-parse", "refs/remotes/origin/main"], tmpDir)
    assert.equal(cached.stdout, pushedMain.stdout)
    const reset = await runGit(["--git-dir", remoteDir, "update-ref", "refs/heads/main", beforeLanded.stdout], tmpDir)
    assert.equal(reset.code, 0, reset.stderr)
    try {
      const result = await push(["main:refs/heads/copy"])
      assert.notEqual(result.code, 0, result.output)
      assert.match(result.output, /blocked push/i)
      assert.match(result.output, /src\/auth\/guard\.ts/)
    } finally {
      await runGit(["--git-dir", remoteDir, "update-ref", "refs/heads/main", pushedMain.stdout], tmpDir)
    }
  })

  it("counts every commit and says so when the remote's base branch is not fetched", async () => {
    // Another clone moves the remote's main past what this repo has. The live
    // base sha is not a local object, so nothing vouches for the history: the
    // hook counts it all and tells the pusher to fetch.
    const otherClone = await makeTmpDir()
    const pushedMain = await runGit(["rev-parse", "main"], tmpDir)
    try {
      // The bare remote's HEAD names init.defaultBranch, which nobody pushed
      // when that is master (the CI default), so ask for main by name.
      const clone = await runGit(["clone", "-q", "--branch", "main", remoteDir, otherClone], tmpDir)
      assert.equal(clone.code, 0, clone.stderr)
      await configureGitIdentity(otherClone)
      await fs.appendFile(path.join(otherClone, "README.md"), "moved on\n", "utf8")
      const added = await runGit(["add", "README.md"], otherClone)
      assert.equal(added.code, 0, added.stderr)
      const committed = await runGit(["commit", "-q", "-m", "Advance main from another clone"], otherClone)
      assert.equal(committed.code, 0, `${committed.stdout}\n${committed.stderr}`)
      const advance = await runGit(["push", "-q", "origin", "main"], otherClone)
      assert.equal(advance.code, 0, advance.stderr)

      const result = await push(["side-b:refs/heads/side-b-copy"])
      assert.notEqual(result.code, 0, result.output)
      assert.match(result.output, /blocked push/i)
      assert.match(result.output, /not fetched/i)
      assert.match(result.output, /git fetch origin/)
      assert.match(result.output, /src\/auth\/guard\.ts/)
    } finally {
      await runGit(["--git-dir", remoteDir, "update-ref", "refs/heads/main", pushedMain.stdout], tmpDir)
      await rmDir(otherClone)
    }
  })

  it("counts every commit and says so when it cannot read the remote's refs", async () => {
    const { spawnSync } = await import("node:child_process")
    const hook = path.join(tmpDir, ".git", "hooks", "pre-push")
    const localSha = await runGit(["rev-parse", "main"], tmpDir)
    const unreachable = path.join(tmpDir, "no-such-remote.git")
    const result = spawnSync("sh", [hook, unreachable, unreachable], {
      cwd: tmpDir,
      input: `refs/heads/main ${localSha.stdout} refs/heads/main ${"0".repeat(40)}\n`,
      encoding: "utf8",
      env: { ...withoutLaneScope(), ...pushEnv },
    })
    const output = `${result.stdout}\n${result.stderr}`
    assert.notEqual(result.status, 0, output)
    assert.match(output, /blocked push/i)
    assert.match(output, /could not read the refs of/i)
    assert.match(output, /src\/auth\/guard\.ts/)
  })
})

describe("managed pre-commit hook", () => {
  let tmpDir

  before(async () => {
    tmpDir = await makeTmpDir()
    const { execFile } = await import("node:child_process")
    const { promisify } = await import("node:util")
    const exec = promisify(execFile)
    await exec("git", ["init", tmpDir])
    await configureGitIdentity(tmpDir)
    await runBtrain(["init", tmpDir, "--hooks"], tmpDir)
    await enableLanes(tmpDir)
    await runBtrain(["init", tmpDir, "--hooks"], tmpDir)
    await fs.mkdir(path.join(tmpDir, "src", "auth"), { recursive: true })
    await fs.mkdir(path.join(tmpDir, "src", "scoring"), { recursive: true })
    await fs.writeFile(path.join(tmpDir, "src", "auth", "guard.ts"), "export const guard = true\n", "utf8")
    await fs.writeFile(path.join(tmpDir, "src", "scoring", "score.ts"), "export const score = 1\n", "utf8")
    await runGit(["add", "."], tmpDir)
    await runGit(["commit", "-m", "Initial commit"], tmpDir)

    let result = await runBtrain(
      [
        "handoff",
        "claim",
        "--repo",
        tmpDir,
        "--lane",
        "a",
        "--task",
        "Auth review",
        "--owner",
        "OwnerBot",
        "--reviewer",
        "ReviewBot",
        "--files",
        "src/auth/",
      ],
      tmpDir,
    )
    assert.equal(result.code, 0, result.stderr)

    result = await runBtrain(
      [
        "handoff",
        "claim",
        "--repo",
        tmpDir,
        "--lane",
        "b",
        "--task",
        "Scoring work",
        "--owner",
        "OwnerBot",
        "--reviewer",
        "ReviewBot",
        "--files",
        "src/scoring/",
      ],
      tmpDir,
    )
    assert.equal(result.code, 0, result.stderr)

    result = await runBtrain(
      [
        ...buildNeedsReviewArgs(tmpDir, {
          actor: "OwnerBot",
          base: "HEAD",
          changed: ["src/auth/ - auth lane is ready for review"],
          verification: ["manual hook setup"],
          gap: ["No product diff needed for hook fixture setup."],
          why: ["Auth lane is waiting for peer review while scoring work continues."],
          reviewAsk: ["Confirm the pre-commit hook only blocks auth lane files."],
        }),
        "--lane",
        "a",
        "--no-diff",
      ],
      tmpDir,
    )
    assert.equal(result.code, 0, result.stderr)
  })

  after(async () => {
    await rmDir(tmpDir)
  })

  it("allows commits for disjoint lane locks while another lane is needs-review", async () => {
    await fs.appendFile(path.join(tmpDir, "src", "scoring", "score.ts"), "export const nextScore = 2\n", "utf8")
    await runGit(["add", "src/scoring/score.ts"], tmpDir)

    const commitResult = await runGit(
      ["commit", "-m", "Scoring change"],
      tmpDir,
      { BTRAIN_AGENT: "OwnerBot" },
    )
    assert.equal(commitResult.code, 0, `${commitResult.stdout}\n${commitResult.stderr}`)

    await fs.appendFile(path.join(tmpDir, "src", "auth", "guard.ts"), "export const stricterGuard = true\n", "utf8")
    await runGit(["add", "src/auth/guard.ts"], tmpDir)

    const blockedResult = await runGit(
      ["commit", "-m", "Auth change while in review"],
      tmpDir,
      { BTRAIN_AGENT: "OwnerBot" },
    )
    const output = `${blockedResult.stdout}\n${blockedResult.stderr}`
    assert.notEqual(blockedResult.code, 0, output)
    assert.match(output, /blocked commit/i)
    assert.match(output, /src\/auth\/guard\.ts/)
    assert.doesNotMatch(output, /src\/scoring\/score\.ts/)
  })

  it("path_matches_lock: a file lock matches only that file, and only a literal /** suffix is a directory glob", async () => {
    // In POSIX sh a `case` pattern `*/**` is just `*/*`, so it matched any
    // lock path with a slash: lock `test/a.test.mjs` became prefix `test` and
    // blocked every staged file under test/.
    const hook = await fs.readFile(path.join(tmpDir, ".git", "hooks", "pre-commit"), "utf8")
    const fn = hook.match(/^path_matches_lock\(\) \{\n[\s\S]*?\n\}\n/m)
    assert.ok(fn, "expected path_matches_lock in the installed hook")

    const cases = [
      // [staged, lock, expected]
      ["test/a.test.mjs", "test/a.test.mjs", true],
      ["test/b.test.mjs", "test/a.test.mjs", false],
      ["test/jev/replay.test.mjs", "test/review-code-rules.test.mjs", false],
      ["src/brain_train/cli.mjs", "src/brain_train/core.mjs", false],
      ["src/auth/guard.ts", "src/auth/", true],
      ["src/auth/deep/x.ts", "src/auth/", true],
      ["src/authz/x.ts", "src/auth/", false],
      ["src/auth/guard.ts", "src/auth", true],
      ["src/auth/guard.ts", "src/**", true],
      ["src/auth/deep/x.ts", "src/auth/**", true],
      ["src/authz/x.ts", "src/auth/**", false],
      ["docs/a.md", "src/**", false],
      ["test/a.test.mjs", " test/a.test.mjs ", true],
      ["test/a.test.mjs", "(none)", false],
    ]
    const script = [
      fn[0],
      ...cases.map(([staged, lock]) =>
        `if path_matches_lock '${staged}' '${lock}'; then echo yes; else echo no; fi`),
    ].join("\n")

    const { execFile } = await import("node:child_process")
    const { promisify } = await import("node:util")
    const { stdout } = await promisify(execFile)("sh", ["-c", script])
    const actual = stdout.trim().split("\n")
    const mismatches = cases
      .map(([staged, lock, expected], i) => ({ staged, lock, expected, got: actual[i] === "yes" }))
      .filter(({ expected, got }) => expected !== got)
    assert.deepEqual(mismatches, [])
  })
})

describe("custom handoff_path", () => {
  let tmpDir

  before(async () => {
    tmpDir = await makeTmpDir()
    const { execFile } = await import("node:child_process")
    const { promisify } = await import("node:util")
    const exec = promisify(execFile)
    await exec("git", ["init", tmpDir])
    await runBtrain(["init", tmpDir], tmpDir)
  })

  after(async () => {
    await rmDir(tmpDir)
  })

  it("uses the configured handoff_path for handoff and loop commands", async () => {
    const customHandoffPath = await setHandoffPath(tmpDir, "workflow/current-handoff.md")

    const claimResult = await runBtrain(
      [
        "handoff",
        "claim",
        "--repo",
        tmpDir,
        "--task",
        "Custom path task",
        "--owner",
        "OwnerBot",
        "--reviewer",
        "ReviewBot",
      ],
      tmpDir,
    )

    assert.equal(claimResult.code, 0)
    await assert.rejects(fs.access(path.join(tmpDir, ".claude", "collab", "HANDOFF_A.md")))

    const handoffContent = await fs.readFile(customHandoffPath, "utf8")
    assert.ok(handoffContent.includes("Task: Custom path task"), handoffContent)
    assert.ok(handoffContent.includes("Status: in-progress"), handoffContent)

    const { stdout: handoffStdout, code: handoffCode } = await runBtrain(["handoff", "--repo", tmpDir], tmpDir)
    assert.equal(handoffCode, 0)
    assert.ok(handoffStdout.includes(`handoff file: ${customHandoffPath}`), handoffStdout)

    const { stdout: loopStdout, code: loopCode } = await runBtrain(["loop", "--repo", tmpDir, "--dry-run"], tmpDir)
    assert.equal(loopCode, 0)
    assert.ok(loopStdout.includes(`handoff file: ${customHandoffPath}`), loopStdout)
    assert.ok(loopStdout.includes("task: Custom path task"), loopStdout)
  })
})

// ──────────────────────────────────────────────
// Helper: enable lanes in project.toml
// ──────────────────────────────────────────────

async function enableLanes(tmpDir) {
  const tomlPath = path.join(tmpDir, ".btrain", "project.toml")
  const toml = await fs.readFile(tomlPath, "utf8")
  const lanesSection = [
    "",
    "[lanes]",
    "enabled = true",
    "",
    "[lanes.a]",
    'handoff_path = ".claude/collab/HANDOFF_A.md"',
    "",
    "[lanes.b]",
    'handoff_path = ".claude/collab/HANDOFF_B.md"',
  ].join("\n")

  await fs.writeFile(tomlPath, toml + lanesSection, "utf8")
}

async function setLaneIdsMetadata(tmpDir, laneIds) {
  const tomlPath = path.join(tmpDir, ".btrain", "project.toml")
  const toml = await fs.readFile(tomlPath, "utf8")
  const updated = toml.replace(/^\[lanes\]\n([\s\S]*?)(?=\n\[lanes\.|\s*$)/m, (match) => {
    const withoutIds = match.replace(/^ids\s*=.*\n?/m, "")
    return `${withoutIds.trimEnd()}\nids = [${laneIds.map((id) => `"${id}"`).join(", ")}]\n`
  })
  await fs.writeFile(tomlPath, updated, "utf8")
}

async function setActiveHarnessProfile(tmpDir, profileId) {
  const tomlPath = path.join(tmpDir, ".btrain", "project.toml")
  const toml = await fs.readFile(tomlPath, "utf8")
  const profileLine = `active_profile = "${profileId}"`
  const updated = /^active_profile\s*=.*$/m.test(toml)
    ? toml.replace(/^active_profile\s*=.*$/m, profileLine)
    : `${toml.trimEnd()}\n\n[harness]\n${profileLine}\n`
  await fs.writeFile(tomlPath, updated, "utf8")
}

// ──────────────────────────────────────────────
// Unit tests: checkLockConflicts
// ──────────────────────────────────────────────

describe("checkLockConflicts", () => {
  it("returns empty when no locks exist", () => {
    const registry = { version: 1, locks: [] }
    const conflicts = checkLockConflicts(registry, "a", ["src/foo.mjs"])
    assert.deepStrictEqual(conflicts, [])
  })

  it("returns empty when file is locked by the same lane", () => {
    const registry = {
      version: 1,
      locks: [{ path: "src/foo.mjs", lane: "a", owner: "Claude" }],
    }
    const conflicts = checkLockConflicts(registry, "a", ["src/foo.mjs"])
    assert.deepStrictEqual(conflicts, [])
  })

  it("detects exact path conflict from another lane", () => {
    const registry = {
      version: 1,
      locks: [{ path: "src/foo.mjs", lane: "b", owner: "Gemini" }],
    }
    const conflicts = checkLockConflicts(registry, "a", ["src/foo.mjs"])
    assert.equal(conflicts.length, 1)
    assert.equal(conflicts[0].lockedBy, "b")
    assert.equal(conflicts[0].owner, "Gemini")
  })

  it("detects directory prefix conflict", () => {
    const registry = {
      version: 1,
      locks: [{ path: "src/auth/", lane: "b", owner: "Gemini" }],
    }
    const conflicts = checkLockConflicts(registry, "a", ["src/auth/login.mjs"])
    assert.equal(conflicts.length, 1)
  })

  it("detects when a claimed file is a parent of a locked path", () => {
    const registry = {
      version: 1,
      locks: [{ path: "src/auth/login.mjs", lane: "b", owner: "Gemini" }],
    }
    const conflicts = checkLockConflicts(registry, "a", ["src/auth/"])
    assert.equal(conflicts.length, 1)
  })

  it("returns empty for non-overlapping paths", () => {
    const registry = {
      version: 1,
      locks: [{ path: "src/auth/", lane: "b", owner: "Gemini" }],
    }
    const conflicts = checkLockConflicts(registry, "a", ["src/scoring/engine.mjs"])
    assert.deepStrictEqual(conflicts, [])
  })
})

describe("automatic claims at lane capacity", () => {
  async function exerciseClaims(run) {
    const repo = await makeTmpDir()
    try {
      await fs.mkdir(path.join(repo, ".btrain"))
      await fs.writeFile(path.join(repo, ".btrain", "project.toml"), [
        "[agents]", 'active = ["alpha", "beta"]',
        "[lanes]", "enabled = true", 'ids = ["a"]',
      ].join("\n"))
      const claim = (task, files, args = []) => runBtrain(
        ["handoff", "claim", "--task", task, "--owner", "alpha", "--files", files, ...args],
        repo,
        { BTRAIN_AGENT: "alpha", BTRAIN_DASHBOARD_DISABLED: "1" },
      )
      const first = await claim("Existing work", "src/first.mjs", ["--lane", "a"])
      assert.equal(first.code, 0, first.stderr)
      await run(repo, claim)
    } finally {
      await rmDir(repo)
    }
  }

  it("allocates distinct lanes for concurrent work and reuses a resolved overflow lane", async () => {
    await exerciseClaims(async (repo, claim) => {
      const results = await Promise.all([claim("Second task", "src/second.mjs"), claim("Third task", "src/third.mjs")])
      for (const result of results) assert.equal(result.code, 0, result.stderr)
      assert.deepEqual(results.flatMap(({ stdout }) =>
        [...stdout.matchAll(/^--- lane ([a-z]+) ---$/gm)].map((match) => match[1])).sort(), ["b", "c"])
      const config = await readProjectConfig(repo)
      assert.deepEqual(getLaneConfigs(config).map(({ id }) => id), ["a", "b", "c"])
      const resolve = await runBtrain(["handoff", "resolve", "--lane", "b", "--summary", "Work completed"], repo, { BTRAIN_AGENT: "alpha" })
      assert.equal(resolve.code, 0, resolve.stderr)
      const reused = await claim("Fourth task", "src/fourth.mjs")
      assert.equal(reused.code, 0, reused.stderr)
      const lane = await runBtrain(["handoff", "--lane", "b"], repo)
      assert.match(lane.stdout, /task: Fourth task/)
      assert.deepEqual(getLaneConfigs(await readProjectConfig(repo)).map(({ id }) => id), ["a", "b", "c"])
    })
  })

  it("archives completed overflow, keeps its history readable, and wakes readers on reuse", async () => {
    await exerciseClaims(async (repo, claim) => {
      const second = await claim("Old overflow task", "src/second.mjs")
      assert.equal(second.code, 0, second.stderr)
      const hash = second.stdout.match(/state hash: (\S+)/)[1]
      const resolve = await runBtrain(["handoff", "resolve", "--lane", "b", "--summary", "First completion"], repo, { BTRAIN_AGENT: "alpha" })
      assert.equal(resolve.code, 0, resolve.stderr)
      assert.match(resolve.stdout, /status: resolved/)
      const roster = async () => getLaneConfigs(await readProjectConfig(repo)).map(({ id }) => id)
      assert.deepEqual(await roster(), ["a"])
      const brief = await runBtrain(["handoff"], repo)
      assert.match(brief.stdout, /1 archived/)
      assert.doesNotMatch(brief.stdout, /Old overflow task/)
      assert.match(brief.stdout, /task: Existing work/)
      const full = await runBtrain(["handoff", "--all"], repo)
      assert.match(full.stdout, /Old overflow task/)
      assert.match(full.stdout, /First completion/)
      const waited = await runBtrain(["handoff", "wait", "--lane", "b", "--since", hash, "--timeout", "1"], repo)
      assert.equal(waited.code, 0, waited.stderr)
      assert.match(waited.stdout, /status: resolved/)
      const status = await runBtrain(["status", "--repo", repo, "--lane", "b", "--json"], repo)
      assert.equal(JSON.parse(status.stdout)[0].current.task, "Old overflow task")
      const { readLaneStates } = await import("../src/brain_train/slack-readers.mjs")
      assert.equal((await readLaneStates(repo)).find((lane) => lane.laneId === "b").status, "resolved")
      const reuse = await claim("Replacement task", "src/next.mjs")
      assert.equal(reuse.code, 0, reuse.stderr)
      assert.match(reuse.stdout, /--- lane b ---/)
      assert.deepEqual(await roster(), ["a", "b"])
      const { readWorkflowEvents } = await import("../src/brain_train/core.mjs")
      const history = await readWorkflowEvents(repo, await readProjectConfig(repo), "b")
      assert.deepEqual(history.filter(e => ["claim", "resolve"].includes(e.type)).map(e => e.type), ["claim", "resolve", "claim"])
    })
  })

  it("does not overwrite a concurrent claim after a stale existence check in init", async () => {
    await exerciseClaims(async (repo) => {
      const inject = path.join(repo, "stale-read.mjs")
      await fs.writeFile(inject, `
        import fs from "node:fs/promises"
        const { access, rename } = fs
        fs.access = async (file, ...args) => {
          if (String(file).endsWith("/HANDOFF_A.md")) throw Object.assign(new Error(), { code: "ENOENT" })
          return access(file, ...args)
        }
        fs.rename = async (from, to) => {
          if (to.endsWith("/HANDOFF_A.md")) throw new Error("attempted to replace published claim")
          return rename(from, to)
        }
      `)
      const init = await runBtrain(["init", repo, "--core-only"], repo, { NODE_OPTIONS: "--import=./stale-read.mjs" })
      assert.equal(init.code, 0, init.stderr)
      assert.match((await runBtrain(["handoff", "--lane", "a"], repo)).stdout, /Existing work/)
    })
  })

  it("keeps the packet archived on a failed restore before publication", async () => {
    await exerciseClaims(async (repo, claim) => {
      const env = { BTRAIN_AGENT: "alpha" }
      assert.equal((await claim("Original", "old.txt")).code, 0)
      assert.equal((await runBtrain(["handoff", "resolve", "--lane", "b", "--summary", "Done"], repo, env)).code, 0)
      await fs.writeFile(path.join(repo, "fail-write.mjs"), `
        import fs from "node:fs/promises"
        const { rename } = fs
        fs.rename = async (from, to) => {
          if (from.includes(".btrain-write-") && to.endsWith("/HANDOFF_OVERFLOW_B.md")) throw new Error("publication failure")
          return rename(from, to)
        }
      `)
      const failure = await runBtrain(["handoff", "claim", "--owner", "alpha", "--task", "Retry", "--files", "new.txt"],
        repo, { ...env, NODE_OPTIONS: "--import=./fail-write.mjs" })
      assert.match(failure.stderr, /publication failure/)
      assert.deepEqual((await readProjectConfig(repo)).archivedOverflowIds, ["b"])
      assert.doesNotMatch((await runBtrain(["locks"], repo)).stdout, /new.txt/)
      assert.match((await claim("Retry", "new.txt")).stdout, /--- lane b ---/)
    })
  })

  for (const reuse of [false, true]) {
    it(`rejects a late update that loses the packet lock to ${reuse ? "reuse" : "archival"}`, async () => {
      await exerciseClaims(async (repo, claim) => {
        const env = { BTRAIN_AGENT: "alpha" }
        const conflict = path.join(repo, ".btrain", "history", "overflow-b.md")
        assert.equal((await claim("Original", "done.txt")).code, 0)
        await fs.mkdir(conflict, { recursive: true })
        for (const id of ["a", "b"]) {
          const done = await runBtrain(["handoff", "resolve", "--lane", id, "--summary", "Done"], repo, env)
          assert.equal(done.code, 0, done.stderr)
        }
        await fs.rmdir(conflict)
        // Run a real claim and deferred sweep after the preflight read, just
        // before the pending metadata update takes the packet lock.
        await fs.writeFile(path.join(repo, "race.mjs"), `
          import fs from "node:fs/promises"
          import { execFileSync } from "node:child_process"
          const { mkdir } = fs
          fs.mkdir = async (file, ...args) => {
            if (String(file).includes("HANDOFF_OVERFLOW_B.md.lock.pending-")) {
              fs.mkdir = mkdir
              const run = (id, task) => execFileSync(process.execPath, [process.argv[1], "handoff", "claim", "--lane", id, "--owner", "alpha",
                "--task", task, "--files", id + ".txt"], { env: { ...process.env, NODE_OPTIONS: "" } })
              run("a", "Concurrent")
              if (${reuse}) run("b", "Replacement")
            }
            return mkdir(file, ...args)
          }
        `)
        const late = await runBtrain(["handoff", "update", "--lane", "b", "--next", "Too late"], repo,
          { ...env, NODE_OPTIONS: "--import=./race.mjs" })
        assert.notEqual(late.code, 0, late.stdout)
        assert.match(late.stderr, /overflow lane b/i)
        const detail = await runBtrain(["handoff", "--lane", "b"], repo)
        if (!reuse) assert.match(detail.stdout, /archived: yes/)
        assert.match(detail.stdout, reuse ? /Replacement/ : /Original/)
        assert.doesNotMatch(detail.stdout, /Too late/)
      })
    })
  }

  it("retries deferred cleanup after a resolved metadata update", async () => {
    await exerciseClaims(async (repo, claim) => {
      const env = { BTRAIN_AGENT: "alpha" }
      const conflict = path.join(repo, ".btrain", "history", "overflow-b.md")
      assert.equal((await claim("Deferred", "done.txt")).code, 0)
      await fs.mkdir(conflict, { recursive: true })
      for (const args of [
        ["resolve", "--lane", "b", "--summary", "Done"],
        ["update", "--lane", "b", "--next", "Retained note"],
        ["resolve", "--lane", "a", "--summary", "Also done"],
      ]) {
        const result = await runBtrain(["handoff", ...args], repo, env)
        assert.equal(result.code, 0, result.stderr)
      }
      await fs.rmdir(conflict)
      assert.equal((await claim("Next task", "next.txt", ["--lane", "a"])).code, 0)
      assert.deepEqual((await readProjectConfig(repo)).archivedOverflowIds, ["b"])
      assert.match((await runBtrain(["handoff", "--lane", "b"], repo)).stdout, /Retained note/)
    })
  })

  it("reserves overflow IDs when adding agents after a burst", async () => {
    await exerciseClaims(async (repo, claim) => {
      assert.equal((await claim("Completed burst", "first.txt")).code, 0)
      assert.equal((await claim("Still busy", "second.txt")).code, 0)
      const done = await runBtrain(["handoff", "resolve", "--lane", "b", "--summary", "Retain this result"],
        repo, { BTRAIN_AGENT: "alpha" })
      assert.equal(done.code, 0, done.stderr)
      for (const args of [
        ["agents", "add", "--repo", repo, "--agent", "gamma", "--lanes-per-agent", "1"],
        ["init", repo, "--core-only"],
      ]) {
        const refresh = await runBtrain(args, repo)
        assert.equal(refresh.code, 0, refresh.stderr)
        const config = await readProjectConfig(repo)
        assert.deepEqual(config.lanes.ids, ["a", "d", "e"])
        assert.deepEqual(config.archivedOverflowIds, ["b"])
        assert.deepEqual(config.overflowLaneIds, ["c"])
        const detail = await runBtrain(["handoff", "--lane", "b"], repo)
        assert.match(detail.stdout, /archived: yes/)
        assert.match(detail.stdout, /Retain this result/)
      }
      assert.match((await claim("After growth", "more.txt")).stdout, /--- lane d ---/)
      assert.match((await claim("Restore", "restore.txt", ["--lane", "b"])).stdout, /--- lane b ---/)
    })
  })

  it("distinguishes archived lanes from unknown IDs and explains explicit reuse", async () => {
    await exerciseClaims(async (repo, claim) => {
      const env = { BTRAIN_AGENT: "alpha" }
      assert.equal((await claim("Temporary", "temp.txt")).code, 0)
      assert.equal((await runBtrain(["handoff", "resolve", "--lane", "b", "--summary", "Done"], repo, env)).code, 0)
      for (const args of [["handoff", "update", "--status", "in-progress"], ["locks", "release-lane"]]) {
        const result = await runBtrain([...args, "--lane", "b"], repo, env)
        assert.notEqual(result.code, 0)
        assert.match(result.stderr, /Lane b is archived/)
        assert.match(result.stderr, /handoff claim --lane b/)
      }
      const unknown = await runBtrain(["locks", "release-lane", "--lane", "z"], repo, env)
      assert.match(unknown.stderr, /Unknown lane: z/)
      const restored = await claim("New task", "new.txt", ["--lane", "b"])
      assert.equal(restored.code, 0, restored.stderr)
      assert.match(restored.stdout, /--- lane b ---/)
    })
  })

  it("summarizes a large configured pool without retiring its lanes or hiding busy work", async () => {
    await exerciseClaims(async (repo) => {
      const configPath = path.join(repo, ".btrain", "project.toml")
      const ids = Array.from({ length: 26 }, (_, i) => String.fromCharCode(97 + i))
      await fs.writeFile(configPath, (await fs.readFile(configPath, "utf8")).replace('["a"]', JSON.stringify(ids)))
      for (const cmd of ["handoff", "status"]) {
        const args = [cmd, "--repo", repo]
        const brief = await runBtrain(args, repo)
        assert.equal(brief.code, 0, brief.stderr)
        assert.match(brief.stdout, /25 idle/)
        assert.match(brief.stdout, /Existing work/)
        assert.doesNotMatch(brief.stdout, /lane z\b/i)
        const full = await runBtrain([...args, "--all"], repo)
        assert.match(full.stdout, /lane z\b/i)
      }
      assert.deepEqual(getLaneConfigs(await readProjectConfig(repo)).map(({ id }) => id), ids)
    })
  })

  it("flags a long quiet review without freeing its lane", async () => {
    await exerciseClaims(async (repo, claim) => {
      const config = path.join(repo, ".btrain", "project.toml")
      await fs.writeFile(config, (await fs.readFile(config, "utf8")).replace('["a"]', '["a","b"]'))
      const after = { status: "needs-review", task: "Waiting on beta", owner: "alpha",
        reviewer: "beta", lastUpdated: "alpha 2000-01-01T00:00:00.000Z" }
      await fs.writeFile(path.join(repo, ".btrain", "events", "lane-b.jsonl"), JSON.stringify({ type: "update", after }))
      for (const cmd of ["handoff", "status"]) {
        const view = await runBtrain([cmd, "--repo", repo], repo)
        assert.match(view.stdout, /Waiting on beta/)
        assert.match(view.stdout, /No handoff update for [0-9]+d/)
      }
      const next = await claim("More work", "new.txt")
      assert.match(next.stdout, /--- lane c ---/)
    })
  })

  it("keeps a resolved overflow with a pending override out of automatic reuse and archival", async () => {
    await exerciseClaims(async (repo, claim) => {
      assert.equal((await claim("Protected", "protected.txt")).code, 0)
      const grant = await runBtrain(["override", "grant", "--action", "force-release", "--lane", "b",
        "--requested-by", "alpha", "--confirmed-by", "Operator", "--reason", "fixture"], repo, { BTRAIN_AGENT: "alpha" })
      assert.equal(grant.code, 0, grant.stderr)
      const resolved = await runBtrain(["handoff", "resolve", "--lane", "b", "--summary", "Done"], repo, { BTRAIN_AGENT: "alpha" })
      assert.equal(resolved.code, 0, resolved.stderr)
      const next = await claim("Different task", "next.txt")
      assert.equal(next.code, 0, next.stderr)
      assert.match(next.stdout, /--- lane c ---/)
      assert.match((await runBtrain(["handoff"], repo)).stdout, /task: Protected/)
      assert.deepEqual(getLaneConfigs(await readProjectConfig(repo)).map(l => l.id), ["a", "b", "c"])
    })
  })

  it("skips an unusable archive and keeps allocating without disturbing the directory", async () => {
    await exerciseClaims(async (repo, claim) => {
      const archive = path.join(repo, ".btrain", "history", "overflow-b.md")
      await fs.mkdir(path.dirname(archive), { recursive: true })
      await fs.writeFile(archive, "unrelated data")
      const result = await claim("Another task", "next.txt")
      assert.equal(result.code, 0, result.stderr)
      assert.match(result.stdout, /--- lane c ---/)
      assert.equal(await fs.readFile(archive, "utf8"), "unrelated data")
    })
  })

  it("drains a burst across worktrees and restores distinct archives on simultaneous claims", async () => {
    await exerciseClaims(async (repo, claim) => {
      const env = { BTRAIN_AGENT: "alpha" }
      const linked = path.join(repo, "linked")
      for (const args of [["init"], ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-m", "Base"],
        ["worktree", "add", "-b", "feature", "linked"]]) {
        const result = await runGit(args, repo)
        assert.equal(result.code, 0, result.stderr)
      }
      for (const id of ["b", "c"]) assert.equal((await claim("Task " + id, id + ".txt")).code, 0)
      const results = await Promise.all(["b", "c"].map(id =>
        runBtrain(["handoff", "resolve", "--lane", id, "--summary", "Finished " + id], linked, env)))
      for (const result of results) assert.equal(result.code, 0, result.stderr)
      assert.deepEqual(getLaneConfigs(await readProjectConfig(repo)).map(l => l.id), ["a"])
      assert.match((await runBtrain(["handoff", "--lane", "b"], repo)).stdout, /Finished b/)
      const restored = await Promise.all([
        claim("Fresh work", "fresh.txt", ["--repo", linked]),
        claim("Other work", "other.txt"),
      ])
      for (const result of restored) assert.equal(result.code, 0, result.stderr)
      assert.deepEqual(restored.map(r => r.stdout.match(/--- lane (\w+) ---/)[1]).sort(), ["b", "c"])
    })
  })

  it("shares overflow between linked worktrees", async () => {
    await exerciseClaims(async (repo) => {
      for (const args of [["init"], ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-m", "Base"],
        ["worktree", "add", "-b", "feature", "linked"]]) {
        const result = await runGit(args, repo)
        assert.equal(result.code, 0, result.stderr)
      }
      const result = await runBtrain(["handoff", "claim", "--task", "Linked task", "--owner", "alpha", "--files", "src/linked.mjs"],
        path.join(repo, "linked"), { BTRAIN_AGENT: "alpha", BTRAIN_DASHBOARD_DISABLED: "1" })
      assert.equal(result.code, 0, result.stderr)
      const rootView = await runBtrain(["handoff", "--lane", "b"], repo)
      assert.match(rootView.stdout, /task: Linked task/)
    })
  })

  it("skips a non-file entry in the overflow namespace", async () => {
    await exerciseClaims(async (repo, claim) => {
      const collab = path.join(repo, ".claude", "collab")
      await fs.symlink(path.join(repo, "untouched.md"), path.join(collab, "HANDOFF_OVERFLOW_B.md"))
      const result = await claim("New task", "src/new.mjs")
      assert.equal(result.code, 0, result.stderr)
      assert.deepEqual(getLaneConfigs(await readProjectConfig(repo)).map(({ id }) => id), ["a", "c"])
      await assert.rejects(fs.access(path.join(repo, "untouched.md")), { code: "ENOENT" })
    })
  })

  it("matches the same task key across different descriptions", async () => {
    await exerciseClaims(async (repo, claim) => {
      const first = await claim("Investigate failed exports", "src/export.mjs", ["--task-key", "issue-24"])
      assert.equal(first.code, 0, first.stderr)
      const duplicate = await claim("Fix the export retry", "src/retry.mjs", ["--task-key", "ISSUE-24"])
      assert.notEqual(duplicate.code, 0)
      assert.match(duplicate.stderr, /already active in lane b/)
      assert.deepEqual(getLaneConfigs(await readProjectConfig(repo)).map(({ id }) => id), ["a", "b"])
    })
  })

  it("rejects concurrent duplicates and overlapping paths without allocating a lane", async () => {
    await exerciseClaims(async (repo, claim) => {
      const results = await Promise.all([claim("Same Task", "src/alpha.mjs"), claim("same   task", "src/beta.mjs")])
      const accepted = results.filter(({ code }) => code === 0)
      assert.equal(accepted.length, 1, results.map(({ stderr }) => stderr).join("\n"))
      const duplicate = results.find(({ code }) => code !== 0)
      assert.match(duplicate.stderr, /already active in lane b/)
      const conflict = await claim("Independent title", "src/")
      assert.notEqual(conflict.code, 0)
      assert.match(conflict.stderr, /File lock conflict/)
      assert.deepEqual(getLaneConfigs(await readProjectConfig(repo)).map(({ id }) => id), ["a", "b"])
    })
  })
})

// ──────────────────────────────────────────────
// Unit tests: findAvailableLane
// ──────────────────────────────────────────────

describe("findAvailableLane", () => {
  it("picks idle lane over resolved", () => {
    const states = [
      { _laneId: "a", status: "in-progress" },
      { _laneId: "b", status: "idle" },
    ]
    assert.equal(findAvailableLane(states), "b")
  })

  it("picks resolved lane when no idle", () => {
    const states = [
      { _laneId: "a", status: "in-progress" },
      { _laneId: "b", status: "resolved" },
    ]
    assert.equal(findAvailableLane(states), "b")
  })

  it("returns null when all lanes are busy", () => {
    const states = [
      { _laneId: "a", status: "in-progress" },
      { _laneId: "b", status: "needs-review" },
    ]
    assert.equal(findAvailableLane(states), null)
  })
})

// ──────────────────────────────────────────────
// Unit tests: getLaneConfigs
// ──────────────────────────────────────────────

describe("getLaneConfigs", () => {
  it("returns null when no lanes section exists", () => {
    assert.equal(getLaneConfigs({}), null)
    assert.equal(getLaneConfigs({ name: "test" }), null)
  })

  it("returns null when lanes.enabled is false", () => {
    assert.equal(getLaneConfigs({ lanes: { enabled: false } }), null)
  })

  it("returns default lane configs (a-d) when lanes is enabled with no subsections", () => {
    const configs = getLaneConfigs({ lanes: { enabled: true } })
    assert.ok(configs)
    assert.equal(configs.length, 4)
    assert.equal(configs[0].id, "a")
    assert.equal(configs[1].id, "b")
    assert.equal(configs[2].id, "c")
    assert.equal(configs[3].id, "d")
  })

  it("derives 2 lanes per active collaborator when names are configured", () => {
    const configs = getLaneConfigs({
      agents: { active: ["Opus 4.6", "GPT-5 Codex", "Gemini 3.1"] },
      lanes: { enabled: true },
    })
    assert.ok(configs)
    assert.equal(configs.length, 6)
    assert.equal(configs[5].id, "f")
  })

  it("uses the configured collaborator count when only one active agent is set", () => {
    const configs = getLaneConfigs({
      agents: { active: ["GPT-5 Codex"] },
      lanes: { enabled: true, per_agent: 3 },
    })
    assert.ok(configs)
    assert.equal(configs.length, 3)
    assert.equal(configs[2].id, "c")
  })

  it("uses lanes.per_agent when deriving the default lane set", () => {
    const configs = getLaneConfigs({
      agents: { active: ["Opus 4.6", "GPT-5 Codex"] },
      lanes: { enabled: true, per_agent: 3 },
    })
    assert.ok(configs)
    assert.equal(configs.length, 6)
    assert.equal(configs[5].id, "f")
  })

  it("uses custom handoff paths from config", () => {
    const configs = getLaneConfigs({
      lanes: {
        enabled: true,
        a: { handoff_path: "custom/A.md" },
        b: { handoff_path: "custom/B.md" },
      },
    })
    assert.equal(configs[0].handoffPath, "custom/A.md")
    assert.equal(configs[1].handoffPath, "custom/B.md")
  })

  it("treats lanes.ids as metadata instead of a real lane", () => {
    const configs = getLaneConfigs({
      lanes: {
        enabled: true,
        ids: ["a", "b", "i"],
        a: { handoff_path: ".claude/collab/HANDOFF_A.md" },
        b: { handoff_path: ".claude/collab/HANDOFF_B.md" },
        i: { handoff_path: ".claude/collab/HANDOFF_I.md" },
      },
    })
    assert.deepStrictEqual(configs.map((config) => config.id), ["a", "b", "i"])
  })

  it("dynamically discovers lanes c and d from config", () => {
    const configs = getLaneConfigs({
      lanes: {
        enabled: true,
        a: { handoff_path: ".claude/collab/HANDOFF_A.md" },
        b: { handoff_path: ".claude/collab/HANDOFF_B.md" },
        c: { handoff_path: ".claude/collab/HANDOFF_C.md" },
        d: { handoff_path: ".claude/collab/HANDOFF_D.md" },
      },
    })
    assert.equal(configs.length, 4)
    assert.equal(configs[0].id, "a")
    assert.equal(configs[1].id, "b")
    assert.equal(configs[2].id, "c")
    assert.equal(configs[3].id, "d")
    assert.equal(configs[2].handoffPath, ".claude/collab/HANDOFF_C.md")
    assert.equal(configs[3].handoffPath, ".claude/collab/HANDOFF_D.md")
  })

  it("generates default handoff paths for unconfigured lanes", () => {
    const configs = getLaneConfigs({
      lanes: {
        enabled: true,
        a: {},
        c: {},
      },
    })
    assert.equal(configs.length, 2)
    assert.equal(configs[0].id, "a")
    assert.equal(configs[0].handoffPath, ".claude/collab/HANDOFF_A.md")
    assert.equal(configs[1].id, "c")
    assert.equal(configs[1].handoffPath, ".claude/collab/HANDOFF_C.md")
  })

  it("sorts multi-letter lane ids in lane order", () => {
    const configs = getLaneConfigs({
      lanes: {
        enabled: true,
        z: {},
        aa: {},
        b: {},
      },
    })
    assert.deepStrictEqual(configs.map((config) => config.id), ["b", "z", "aa"])
  })
})

// ──────────────────────────────────────────────
// Integration tests: lane upgrade migration (2→4)
// ──────────────────────────────────────────────

describe("lane upgrade migration", () => {
  let tmpDir

  before(async () => {
    tmpDir = await makeTmpDir()
    const { execFile } = await import("node:child_process")
    const { promisify } = await import("node:util")
    const exec = promisify(execFile)
    await exec("git", ["init", tmpDir])
    await runBtrain(["init", tmpDir], tmpDir)

    // Simulate an old 2-lane repo by removing lanes c and d from the toml
    const tomlPath = path.join(tmpDir, ".btrain", "project.toml")
    let toml = await fs.readFile(tomlPath, "utf8")
    toml = toml.replace(/\n\[lanes\.c\][\s\S]*?\[lanes\.d\][\s\S]*$/, "\n")
    await fs.writeFile(tomlPath, toml, "utf8")

    // Remove the scaffolded C/D handoff files
    const collabDir = path.join(tmpDir, ".claude", "collab")
    await fs.rm(path.join(collabDir, "HANDOFF_C.md"), { force: true })
    await fs.rm(path.join(collabDir, "HANDOFF_D.md"), { force: true })
  })

  after(async () => {
    await rmDir(tmpDir)
  })

  it("re-running init adds missing lanes c and d to existing 2-lane config", async () => {
    // Verify only A/B exist before upgrade
    const tomlBefore = await fs.readFile(path.join(tmpDir, ".btrain", "project.toml"), "utf8")
    assert.ok(tomlBefore.includes("[lanes.a]"), "Should have lane a before upgrade")
    assert.ok(tomlBefore.includes("[lanes.b]"), "Should have lane b before upgrade")
    assert.ok(!tomlBefore.includes("[lanes.c]"), "Should NOT have lane c before upgrade")
    assert.ok(!tomlBefore.includes("[lanes.d]"), "Should NOT have lane d before upgrade")

    // Run init to trigger migration
    const { code, stderr } = await runBtrain(["init", tmpDir], tmpDir)
    assert.equal(code, 0, stderr)

    // Verify lanes c and d were added to toml
    const tomlAfter = await fs.readFile(path.join(tmpDir, ".btrain", "project.toml"), "utf8")
    assert.ok(tomlAfter.includes("[lanes.c]"), "Should have lane c after upgrade")
    assert.ok(tomlAfter.includes("[lanes.d]"), "Should have lane d after upgrade")
    assert.ok(tomlAfter.includes("HANDOFF_C.md"), "Should have HANDOFF_C path")
    assert.ok(tomlAfter.includes("HANDOFF_D.md"), "Should have HANDOFF_D path")

    // Verify handoff files were scaffolded
    await assert.doesNotReject(fs.access(path.join(tmpDir, ".claude", "collab", "HANDOFF_C.md")), "HANDOFF_C.md should exist")
    await assert.doesNotReject(fs.access(path.join(tmpDir, ".claude", "collab", "HANDOFF_D.md")), "HANDOFF_D.md should exist")

    // Verify existing lanes a/b are untouched
    assert.ok(tomlAfter.includes("[lanes.a]"), "Lane a should still exist")
    assert.ok(tomlAfter.includes("[lanes.b]"), "Lane b should still exist")
  })
})

describe("lane ids metadata compatibility", () => {
  it("does not scaffold a bogus ids lane when [lanes].ids is present", async () => {
    const tmpDir = await makeTmpDir()
    const { execFile } = await import("node:child_process")
    const { promisify } = await import("node:util")
    const exec = promisify(execFile)

    try {
      await exec("git", ["init", tmpDir])
      await runBtrain(["init", tmpDir], tmpDir)
      await enableLanes(tmpDir)
      await setLaneIdsMetadata(tmpDir, ["a", "b"])
      await runBtrain(["init", tmpDir], tmpDir)

      await assert.doesNotReject(fs.access(path.join(tmpDir, ".claude", "collab", "HANDOFF_A.md")))
      await assert.doesNotReject(fs.access(path.join(tmpDir, ".claude", "collab", "HANDOFF_B.md")))
      await assert.rejects(fs.access(path.join(tmpDir, ".claude", "collab", "HANDOFF_IDS.md")))

      const handoffResult = await runBtrain(["handoff", "--repo", tmpDir], tmpDir)
      assert.equal(handoffResult.code, 0, handoffResult.stderr)
      assert.ok(!handoffResult.stdout.includes("--- lane ids ---"), handoffResult.stdout)
    } finally {
      await rmDir(tmpDir)
    }
  })
})

// ──────────────────────────────────────────────
// Integration tests: multi-lane handoff lifecycle
// ──────────────────────────────────────────────

describe("multi-lane handoff lifecycle", () => {
  let tmpDir

  before(async () => {
    tmpDir = await makeTmpDir()
    const { execFile } = await import("node:child_process")
    const { promisify } = await import("node:util")
    const exec = promisify(execFile)
    await exec("git", ["init", tmpDir])
    await configureGitIdentity(tmpDir)
    await exec("git", ["-C", tmpDir, "commit", "--allow-empty", "-m", "initial"])
    await runBtrain(["init", tmpDir, "--agent", "Claude", "--agent", "Gemini"], tmpDir)
    await enableLanes(tmpDir)
    // Re-run init to create lane handoff files
    await runBtrain(["init", tmpDir, "--agent", "Claude", "--agent", "Gemini"], tmpDir)
  })

  after(async () => {
    await rmDir(tmpDir)
  })

  it("init creates per-lane handoff files", async () => {
    const handoffA = path.join(tmpDir, ".claude", "collab", "HANDOFF_A.md")
    const handoffB = path.join(tmpDir, ".claude", "collab", "HANDOFF_B.md")
    const locksFile = path.join(tmpDir, ".btrain", "locks.json")

    await assert.doesNotReject(fs.access(handoffA), "HANDOFF_A.md should exist")
    await assert.doesNotReject(fs.access(handoffB), "HANDOFF_B.md should exist")
    await assert.doesNotReject(fs.access(locksFile), "locks.json should exist")
  })

  it("handoff --all shows both lanes", async () => {
    const { stdout } = await runBtrain(["handoff", "--repo", tmpDir, "--all"], tmpDir)
    assert.ok(stdout.includes("lane a"), `Expected lane a output: ${stdout}`)
    assert.ok(stdout.includes("lane b"), `Expected lane b output: ${stdout}`)
  })

  it("claim with --lane targets specific lane", async () => {
    const { stdout } = await runBtrain(
      ["handoff", "claim", "--repo", tmpDir, "--lane", "a", "--task", "Auth work", "--owner", "Claude", "--reviewer", "Gemini", "--files", "src/auth/"],
      tmpDir,
    )
    assert.ok(stdout.includes("status: in-progress"), `Expected in-progress: ${stdout}`)
    assert.ok(stdout.includes("Auth work"), `Expected task name: ${stdout}`)
    assert.ok(stdout.includes("objective: Auth work"), `Expected lane objective: ${stdout}`)
    assert.ok(stdout.includes("constraints:"), `Expected constraint heading: ${stdout}`)
    assert.ok(
      stdout.includes("  - Stay within locked files unless the lane is re-scoped: src/auth/"),
      `Expected lane constraint: ${stdout}`,
    )
    assert.ok(stdout.includes("locked files: src/auth/"), `Expected lock summary: ${stdout}`)
    assert.ok(stdout.includes("lock state: active"), `Expected active lock state: ${stdout}`)

    // Verify lane-specific handoff file was written
    const contentA = await fs.readFile(path.join(tmpDir, ".claude", "collab", "HANDOFF_A.md"), "utf8")
    assert.ok(contentA.includes("Auth work"), "Lane A handoff should contain the task")
    assert.ok(contentA.includes("Status: in-progress"), "Lane A should be in-progress")

    // Verify lane B is still idle
    const contentB = await fs.readFile(path.join(tmpDir, ".claude", "collab", "HANDOFF_B.md"), "utf8")
    assert.ok(contentB.includes("Status: idle"), "Lane B should still be idle")
  })

  it("claim on lane b while lane a is in-progress", async () => {
    const { stdout } = await runBtrain(
      ["handoff", "claim", "--repo", tmpDir, "--lane", "b", "--task", "Scoring work", "--owner", "Gemini", "--reviewer", "Claude", "--files", "src/scoring/"],
      tmpDir,
    )
    assert.ok(stdout.includes("Scoring work"), `Expected task name: ${stdout}`)

    // Both lanes should be in-progress
    const contentA = await fs.readFile(path.join(tmpDir, ".claude", "collab", "HANDOFF_A.md"), "utf8")
    const contentB = await fs.readFile(path.join(tmpDir, ".claude", "collab", "HANDOFF_B.md"), "utf8")
    assert.ok(contentA.includes("Status: in-progress"), "Lane A should be in-progress")
    assert.ok(contentB.includes("Status: in-progress"), "Lane B should be in-progress")
  })

  it("locks are created during lane claim", async () => {
    const { stdout } = await runBtrain(["locks", "--repo", tmpDir], tmpDir)
    assert.ok(stdout.includes("src/auth/"), `Expected auth lock: ${stdout}`)
    assert.ok(stdout.includes("src/scoring/"), `Expected scoring lock: ${stdout}`)
    assert.ok(stdout.includes("lane a"), `Expected lane a lock: ${stdout}`)
    assert.ok(stdout.includes("lane b"), `Expected lane b lock: ${stdout}`)
  })

  it("rejects lane review handoffs when the locked files have no reviewable diff", async () => {
    const { code, stderr } = await runBtrain(
      [
        ...buildNeedsReviewArgs(tmpDir, {
          actor: "Claude",
          base: "HEAD",
          changed: ["src/auth/guard.ts - supposed auth lane work"],
          verification: ["node --test test/core.test.mjs"],
          gap: ["Did not run a browser login smoke test"],
          why: ["Auth lane is supposedly ready for review."],
          reviewAsk: ["Check the auth lane changes."],
        }),
        "--lane",
        "a",
      ],
      tmpDir,
    )

    assert.notEqual(code, 0)
    assert.match(stderr, /reviewable diff in locked files/)
  })

  it("allows lane review handoffs with --no-diff even without a reviewable diff", async () => {
    const { code, stderr } = await runBtrain(
      [
        ...buildNeedsReviewArgs(tmpDir, {
          actor: "Claude",
          base: "feat/auth-work",
          changed: ["docs/README.md - documentation-only update"],
          verification: ["manual review of docs"],
          gap: ["None - docs only"],
          why: ["Documentation update for auth module."],
          reviewAsk: ["Verify docs accuracy."],
        }),
        "--lane",
        "a",
        "--no-diff",
      ],
      tmpDir,
    )

    assert.equal(code, 0, `Expected success but got stderr: ${stderr}`)
  })

  it("accepts later lane updates when locked files were stored as a legacy space-separated blob", async () => {
    const legacyDir = await makeTmpDir()
    const { execFile } = await import("node:child_process")
    const { promisify } = await import("node:util")
    const exec = promisify(execFile)

    try {
      await exec("git", ["init", legacyDir])
      await runBtrain(["init", legacyDir], legacyDir)
      await enableLanes(legacyDir)
      await runBtrain(["init", legacyDir], legacyDir)

      const claimResult = await runBtrain(
        [
          "handoff",
          "claim",
          "--repo",
          legacyDir,
          "--lane",
          "a",
          "--task",
          "Auth work",
          "--owner",
          "Claude",
          "--reviewer",
          "Gemini",
          "--files",
          "src/auth/guard.ts,src/auth/util.ts",
        ],
        legacyDir,
      )
      assert.equal(claimResult.code, 0, claimResult.stderr)

      await fs.mkdir(path.join(legacyDir, "src", "auth"), { recursive: true })
      await fs.writeFile(path.join(legacyDir, "src", "auth", "guard.ts"), "export const guard = true\n", "utf8")
      await fs.writeFile(path.join(legacyDir, "src", "auth", "util.ts"), "export const util = true\n", "utf8")

      const reviewResult = await runBtrain(
        [
          ...buildNeedsReviewArgs(legacyDir, {
            actor: "Claude",
            reviewer: "Gemini",
            base: "HEAD",
            changed: ["src/auth/guard.ts - auth guard", "src/auth/util.ts - auth util"],
            verification: ["node --test test/core.test.mjs", "[X] code-simplifier passed"],
            gap: ["Did not run manual smoke validation"],
            why: ["Auth lane is ready for review."],
            reviewAsk: ["Check the auth lane changes."],
          }),
          "--lane",
          "a",
        ],
        legacyDir,
      )
      assert.equal(reviewResult.code, 0, reviewResult.stderr)

      const handoffPath = path.join(legacyDir, ".claude", "collab", "HANDOFF_A.md")
      const handoffContent = await fs.readFile(handoffPath, "utf8")
      const legacyContent = handoffContent.replace(
        "Locked Files: src/auth/guard.ts, src/auth/util.ts",
        "Locked Files: src/auth/guard.ts src/auth/util.ts",
      )
      await fs.writeFile(handoffPath, legacyContent, "utf8")

      const rerouteResult = await runBtrain(
        ["handoff", "update", "--repo", legacyDir, "--lane", "a", "--reviewer", "Codex", "--actor", "Claude"],
        legacyDir,
      )

      assert.equal(rerouteResult.code, 0, rerouteResult.stderr)
      assert.ok(rerouteResult.stdout.includes("peer reviewer: Codex"), rerouteResult.stdout)
    } finally {
      await rmDir(legacyDir)
    }
  })

  it("does not split a legitimate locked file path that contains spaces", async () => {
    const spacedDir = await makeTmpDir()
    const { execFile } = await import("node:child_process")
    const { promisify } = await import("node:util")
    const exec = promisify(execFile)

    try {
      await exec("git", ["init", spacedDir])
      await runBtrain(["init", spacedDir], spacedDir)
      await enableLanes(spacedDir)
      await runBtrain(["init", spacedDir], spacedDir)

      const claimResult = await runBtrain(
        [
          "handoff",
          "claim",
          "--repo",
          spacedDir,
          "--lane",
          "a",
          "--task",
          "Docs work",
          "--owner",
          "Claude",
          "--reviewer",
          "Gemini",
          "--files",
          "docs/My File.md",
        ],
        spacedDir,
      )
      assert.equal(claimResult.code, 0, claimResult.stderr)

      const updateResult = await runBtrain(
        ["handoff", "update", "--repo", spacedDir, "--lane", "a", "--reviewer", "Codex", "--actor", "Claude"],
        spacedDir,
      )

      assert.equal(updateResult.code, 0, updateResult.stderr)
      assert.ok(updateResult.stdout.includes("peer reviewer: Codex"), updateResult.stdout)
      assert.ok(updateResult.stdout.includes("docs/My File.md"), updateResult.stdout)
    } finally {
      await rmDir(spacedDir)
    }
  })

  it("update lane a to needs-review", async () => {
    await fs.mkdir(path.join(tmpDir, "src", "auth"), { recursive: true })
    await fs.writeFile(path.join(tmpDir, "src", "auth", "guard.ts"), "export const guard = true\n", "utf8")

    const { stdout, code, stderr } = await runBtrain(
      [
        ...buildNeedsReviewArgs(tmpDir, {
          actor: "Claude",
          base: "feat/auth-work",
          changed: ["src/auth/guard.ts - add the auth guard implementation"],
          verification: ["node --test test/core.test.mjs"],
          gap: ["Did not run a browser login smoke test"],
          why: ["Auth lane is ready for peer review."],
          reviewAsk: ["Check the auth lock scope and review context rendering."],
        }),
        "--lane",
        "a",
      ],
      tmpDir,
    )

    assert.equal(code, 0, stderr)
    assert.ok(stdout.includes("lane a"), stdout)

    const contentA = await fs.readFile(path.join(tmpDir, ".claude", "collab", "HANDOFF_A.md"), "utf8")
    assert.ok(contentA.includes("Status: needs-review"), "Lane A should be needs-review")
    assert.ok(contentA.includes("Peer Reviewer: Gemini"), contentA)

    // Lane B should still be in-progress
    const contentB = await fs.readFile(path.join(tmpDir, ".claude", "collab", "HANDOFF_B.md"), "utf8")
    assert.ok(contentB.includes("Status: in-progress"), "Lane B should still be in-progress")
  })

  it("routes lane repair-needed back to the last canonical lane actor", async () => {
    const { stdout, code, stderr } = await runBtrain(
      buildRepairNeededArgs(tmpDir, {
        lane: "a",
        actor: "Gemini",
        reasonCode: "invalid-handoff",
        reasonTags: ["review-context"],
      }),
      tmpDir,
    )

    assert.equal(code, 0, stderr)
    assert.ok(stdout.includes("lane a"), stdout)
    assert.ok(stdout.includes("reason code: invalid-handoff"), stdout)
    assert.ok(stdout.includes("repair owner: Claude"), stdout)
    assert.ok(stdout.includes("repair attempts: 1"), stdout)

    const statusResult = await runBtrain(["status", "--repo", tmpDir], tmpDir)
    assert.ok(statusResult.stdout.includes("repair owner: Claude"), statusResult.stdout)

    const doctorResult = await runBtrain(["doctor", "--repo", tmpDir], tmpDir)
    assert.ok(doctorResult.stdout.includes("Lane a is `repair-needed` and assigned to Claude."), doctorResult.stdout)

    const clearResult = await runBtrain(
      ["handoff", "update", "--repo", tmpDir, "--lane", "a", "--status", "in-progress", "--actor", "Claude"],
      tmpDir,
    )
    assert.equal(clearResult.code, 0, clearResult.stderr)
    const resetResult = await runBtrain(
      ["handoff", "update", "--repo", tmpDir, "--lane", "a", "--status", "needs-review", "--actor", "Claude"],
      tmpDir,
    )
    assert.equal(resetResult.code, 0, resetResult.stderr)
  })

  it("resolve lane a releases its locks", async () => {
    const pickup = await runBtrain(["handoff", "--repo", tmpDir, "--lane", "a"], tmpDir, { BTRAIN_AGENT: "Gemini" })
    assert.equal(pickup.code, 0, pickup.stderr)
    await runBtrain(
      ["handoff", "resolve", "--repo", tmpDir, "--lane", "a", "--summary", "Auth done", "--actor", "Gemini"],
      tmpDir,
    )

    const contentA = await fs.readFile(path.join(tmpDir, ".claude", "collab", "HANDOFF_A.md"), "utf8")
    assert.ok(contentA.includes("Status: resolved"), "Lane A should be resolved")
    assert.match(contentA, /^Locked Files:\s*$/m, "Lane A should clear Locked Files on resolve")

    // Lane A locks should be released, Lane B locks should remain
    const locks = JSON.parse(await fs.readFile(path.join(tmpDir, ".btrain", "locks.json"), "utf8"))
    const laneALocks = locks.locks.filter((l) => l.lane === "a")
    const laneBLocks = locks.locks.filter((l) => l.lane === "b")
    assert.equal(laneALocks.length, 0, "Lane A should have no locks")
    assert.ok(laneBLocks.length > 0, "Lane B should still have locks")
  })

  it("locks release-lane requires an audited override for an active lane", async () => {
    // spec 002 v1.1.2 + spec 006 FR-2c/FR-2d: suspending an active lane's
    // lock coverage requires a granted, human-confirmed force-release
    // override.
    const rejected = await runBtrain(
      ["locks", "release-lane", "--repo", tmpDir, "--lane", "b"],
      tmpDir,
    )
    assert.notEqual(rejected.code, 0, rejected.stdout)
    assert.ok(rejected.stderr.includes("force-release"), rejected.stderr)

    const granted = await runBtrain(
      [
        "override", "grant", "--repo", tmpDir,
        "--action", "force-release",
        "--lane", "b",
        "--requested-by", "Gemini",
        "--confirmed-by", "human",
        "--reason", "test: audited release of lane b",
      ],
      tmpDir,
    )
    assert.equal(granted.code, 0, granted.stderr)

    const { stdout } = await runBtrain(
      ["locks", "release-lane", "--repo", tmpDir, "--lane", "b"],
      tmpDir,
    )
    assert.ok(stdout.includes("Released"), stdout)

    const locks = JSON.parse(await fs.readFile(path.join(tmpDir, ".btrain", "locks.json"), "utf8"))
    assert.equal(locks.locks.length, 0, "All locks should be released")
  })
})

// ──────────────────────────────────────────────
// Integration tests: multi-lane guardrails
// ──────────────────────────────────────────────

describe("multi-lane guardrails", () => {
  let tmpDir

  before(async () => {
    tmpDir = await makeTmpDir()
    const { execFile } = await import("node:child_process")
    const { promisify } = await import("node:util")
    const exec = promisify(execFile)
    await exec("git", ["init", tmpDir])
    await runBtrain(["init", tmpDir], tmpDir)
    await enableLanes(tmpDir)
    await runBtrain(["init", tmpDir], tmpDir)
  })

  after(async () => {
    await rmDir(tmpDir)
  })

  it("requires --files when claiming a lane", async () => {
    const { stderr, code } = await runBtrain(
      ["handoff", "claim", "--repo", tmpDir, "--lane", "a", "--task", "Unsafely unscoped", "--owner", "Claude", "--reviewer", "Gemini"],
      tmpDir,
    )

    assert.notEqual(code, 0)
    assert.ok(stderr.includes("require --files"), stderr)
  })

  it("requires --lane for update and resolve in multi-lane mode", async () => {
    const updateResult = await runBtrain(
      ["handoff", "update", "--repo", tmpDir, "--status", "needs-review", "--actor", "Claude"],
      tmpDir,
    )
    assert.notEqual(updateResult.code, 0)
    assert.ok(updateResult.stderr.includes("requires --lane"), updateResult.stderr)

    const resolveResult = await runBtrain(
      ["handoff", "resolve", "--repo", tmpDir, "--summary", "done", "--actor", "Gemini"],
      tmpDir,
    )
    assert.notEqual(resolveResult.code, 0)
    assert.ok(resolveResult.stderr.includes("requires --lane"), resolveResult.stderr)
  })

  it("rejects claiming an already-active lane", async () => {
    const claimResult = await runBtrain(
      ["handoff", "claim", "--repo", tmpDir, "--lane", "a", "--task", "Auth", "--owner", "Claude", "--reviewer", "Gemini", "--files", "src/auth/"],
      tmpDir,
    )
    assert.equal(claimResult.code, 0, claimResult.stderr)

    const secondClaim = await runBtrain(
      ["handoff", "claim", "--repo", tmpDir, "--lane", "a", "--task", "More auth", "--owner", "Claude", "--reviewer", "Gemini", "--files", "src/auth/"],
      tmpDir,
    )
    assert.notEqual(secondClaim.code, 0)
    assert.ok(secondClaim.stderr.includes("already `in-progress`"), secondClaim.stderr)
  })

  it("resyncs the lane lock registry when --files changes", async () => {
    const { stdout, code, stderr } = await runBtrain(
      ["handoff", "update", "--repo", tmpDir, "--lane", "a", "--files", "src/auth/, test/auth/", "--actor", "Claude"],
      tmpDir,
    )
    assert.equal(code, 0, stderr)
    assert.ok(stdout.includes("locked files: src/auth/, test/auth/"), stdout)
    assert.ok(stdout.includes("lock state: active"), stdout)

    const contentA = await fs.readFile(path.join(tmpDir, ".claude", "collab", "HANDOFF_A.md"), "utf8")
    assert.ok(contentA.includes("Locked Files: src/auth/, test/auth/"), contentA)

    const locks = JSON.parse(await fs.readFile(path.join(tmpDir, ".btrain", "locks.json"), "utf8"))
    const laneALocks = locks.locks.filter((lock) => lock.lane === "a").map((lock) => lock.path).sort()
    assert.deepStrictEqual(laneALocks, ["src/auth/", "test/auth/"])
  })

  it("does not allow in-progress without active locks after resolve", async () => {
    const resolveResult = await runBtrain(
      ["handoff", "resolve", "--repo", tmpDir, "--lane", "a", "--summary", "done", "--actor", "Gemini"],
      tmpDir,
    )
    assert.equal(resolveResult.code, 0, resolveResult.stderr)

    const updateResult = await runBtrain(
      ["handoff", "update", "--repo", tmpDir, "--lane", "a", "--status", "in-progress", "--actor", "Claude"],
      tmpDir,
    )
    assert.notEqual(updateResult.code, 0)
    assert.ok(updateResult.stderr.includes("without locked files"), updateResult.stderr)
  })
})

// ──────────────────────────────────────────────
// Integration tests: lock conflict detection
// ──────────────────────────────────────────────

describe("multi-lane lock conflicts", () => {
  let tmpDir

  before(async () => {
    tmpDir = await makeTmpDir()
    const { execFile } = await import("node:child_process")
    const { promisify } = await import("node:util")
    const exec = promisify(execFile)
    await exec("git", ["init", tmpDir])
    await runBtrain(["init", tmpDir], tmpDir)
    await enableLanes(tmpDir)
    await runBtrain(["init", tmpDir], tmpDir)
  })

  after(async () => {
    await rmDir(tmpDir)
  })

  it("claiming overlapping files on different lanes fails", async () => {
    // Claim lane A with src/shared/
    await runBtrain(
      ["handoff", "claim", "--repo", tmpDir, "--lane", "a", "--task", "Task A", "--owner", "Claude", "--reviewer", "Gemini", "--files", "src/shared/"],
      tmpDir,
    )

    // Claiming lane B with overlapping path should fail
    const { stderr, code } = await runBtrain(
      ["handoff", "claim", "--repo", tmpDir, "--lane", "b", "--task", "Task B", "--owner", "Gemini", "--reviewer", "Claude", "--files", "src/shared/utils.mjs"],
      tmpDir,
    )

    assert.ok(code !== 0 || stderr.includes("lock conflict"), `Expected lock conflict error: ${stderr}`)
  })

  it("claiming non-overlapping files on different lanes succeeds", async () => {
    // Clean up lane A first
    await runBtrain(
      ["handoff", "resolve", "--repo", tmpDir, "--lane", "a", "--summary", "done", "--actor", "Gemini"],
      tmpDir,
    )

    // Claim lane A with src/auth/
    await runBtrain(
      ["handoff", "claim", "--repo", tmpDir, "--lane", "a", "--task", "Auth", "--owner", "Claude", "--reviewer", "Gemini", "--files", "src/auth/"],
      tmpDir,
    )

    // Claim lane B with src/scoring/ — should succeed
    const { code } = await runBtrain(
      ["handoff", "claim", "--repo", tmpDir, "--lane", "b", "--task", "Scoring", "--owner", "Gemini", "--reviewer", "Claude", "--files", "src/scoring/"],
      tmpDir,
    )

    assert.equal(code, 0, "Non-overlapping file claims should succeed")
  })
})

describe("handoff history launch-agent rename compatibility", () => {
  let tmpDir

  before(async () => {
    tmpDir = await makeTmpDir()
  })

  after(async () => {
    await rmDir(tmpDir)
  })

  it("register-handoff-watch keeps legacy installs updated while writing the new watch list", async () => {
    const codexHome = path.join(tmpDir, "codex-home-register")
    const fakeHome = path.join(tmpDir, "home-register")
    const legacyDir = path.join(codexHome, "collab", "ai_sales_brain_train")
    const legacyWatchListPath = path.join(legacyDir, "handoff-watch-paths.txt")
    const newWatchListPath = path.join(codexHome, "collab", "btrain", "handoff-watch-paths.txt")
    const launchctlLog = path.join(tmpDir, "launchctl-register.log")
    const targetRepo = path.join(tmpDir, "watched-repo")
    const fakeBinDir = await setupFakeLaunchctl(tmpDir)

    await fs.mkdir(fakeHome, { recursive: true })
    await fs.mkdir(legacyDir, { recursive: true })
    await fs.mkdir(targetRepo, { recursive: true })
    await fs.writeFile(legacyWatchListPath, "", "utf8")
    await fs.writeFile(launchctlLog, "", "utf8")

    const result = await runShellScript(
      "scripts/register-handoff-watch-path.sh",
      [targetRepo],
      process.cwd(),
      {
        CODEX_HOME: codexHome,
        HOME: fakeHome,
        PATH: `${fakeBinDir}:${process.env.PATH || ""}`,
        FAKE_LAUNCHCTL_LOG: launchctlLog,
        FAKE_LAUNCHCTL_ACTIVE_LABELS: "com.codeslp.handoff-history.ai-sales-brain-train",
      },
    )

    assert.equal(result.code, 0, result.stderr)
    assert.ok((await fs.readFile(newWatchListPath, "utf8")).includes(targetRepo))
    assert.ok((await fs.readFile(legacyWatchListPath, "utf8")).includes(targetRepo))

    const launchctlCalls = await fs.readFile(launchctlLog, "utf8")
    assert.match(launchctlCalls, /print gui\/\d+\/com\.codeslp\.handoff-history\.ai-sales-brain-train/)
    assert.match(launchctlCalls, /kickstart -k gui\/\d+\/com\.codeslp\.handoff-history\.ai-sales-brain-train/)
  })

  it("install-handoff-history-agent reuses legacy config and migrates watched repos", async () => {
    const codexHome = path.join(tmpDir, "codex-home-install")
    const fakeHome = path.join(tmpDir, "home-install")
    const legacyDir = path.join(codexHome, "collab", "ai_sales_brain_train")
    const legacyConfigPath = path.join(legacyDir, "handoff-history-agent.env")
    const legacyWatchListPath = path.join(legacyDir, "handoff-watch-paths.txt")
    const newConfigPath = path.join(codexHome, "collab", "btrain", "handoff-history-agent.env")
    const newWatchListPath = path.join(codexHome, "collab", "btrain", "handoff-watch-paths.txt")
    const launchctlLog = path.join(tmpDir, "launchctl-install.log")
    const fakeBinDir = await setupFakeLaunchctl(path.join(tmpDir, "install-bin"))
    const historyPath = path.join(tmpDir, "history.md")
    const existingWatchedRepo = path.join(tmpDir, "existing-watched-repo")
    const currentWatchedRepo = path.join(tmpDir, "current-watched-repo")

    await fs.mkdir(fakeHome, { recursive: true })
    await fs.mkdir(legacyDir, { recursive: true })
    await fs.mkdir(existingWatchedRepo, { recursive: true })
    await fs.mkdir(currentWatchedRepo, { recursive: true })
    await fs.writeFile(historyPath, "# history\n", "utf8")
    await fs.writeFile(
      legacyConfigPath,
      `HANDOFF_HISTORY_PATH=${historyPath}\nHANDOFF_WATCH_CONFIG_PATH=${legacyWatchListPath}\n`,
      "utf8",
    )
    await fs.writeFile(legacyWatchListPath, `${existingWatchedRepo}\n`, "utf8")
    await fs.writeFile(launchctlLog, "", "utf8")

    const result = await runShellScript(
      "scripts/install-handoff-history-launch-agent.sh",
      [],
      process.cwd(),
      {
        CODEX_HOME: codexHome,
        HOME: fakeHome,
        PATH: `${fakeBinDir}:${process.env.PATH || ""}`,
        FAKE_LAUNCHCTL_LOG: launchctlLog,
        WATCH_REPO_PATH_OVERRIDE: currentWatchedRepo,
      },
    )

    assert.equal(result.code, 0, result.stderr)

    const newConfig = await fs.readFile(newConfigPath, "utf8")
    const newWatchList = await fs.readFile(newWatchListPath, "utf8")
    assert.ok(newConfig.includes(`HANDOFF_HISTORY_PATH=${historyPath}`), newConfig)
    assert.ok(newWatchList.includes(existingWatchedRepo), newWatchList)
    assert.ok(newWatchList.includes(currentWatchedRepo), newWatchList)

    const launchctlCalls = await fs.readFile(launchctlLog, "utf8")
    assert.match(launchctlCalls, /bootout gui\/\d+\/com\.codeslp\.handoff-history\.ai-sales-brain-train/)
    assert.match(launchctlCalls, /bootstrap gui\/\d+ .*com\.codeslp\.handoff-history\.btrain\.plist/)
  })

  it("bootstrapped repo history helpers derive repo-specific paths and labels", async () => {
    const repoRoot = path.join(tmpDir, "mech_ai-demo")
    const codexHome = path.join(tmpDir, "codex-home-generic")
    const fakeHome = path.join(tmpDir, "home-generic")
    const launchctlLog = path.join(tmpDir, "launchctl-generic.log")
    const fakeBinDir = await setupFakeLaunchctl(path.join(tmpDir, "generic-bin"))
    const historyPath = path.join(tmpDir, "generic-history.md")
    const watchedRepo = path.join(tmpDir, "generic-watched-repo")
    const expectedConfigDir = path.join(codexHome, "collab", "mech_ai_demo")
    const expectedConfigPath = path.join(expectedConfigDir, "handoff-history-agent.env")
    const expectedWatchListPath = path.join(expectedConfigDir, "handoff-watch-paths.txt")
    const expectedPlistPath = path.join(fakeHome, "Library", "LaunchAgents", "com.codeslp.handoff-history.mech-ai-demo.plist")

    await fs.mkdir(repoRoot, { recursive: true })
    await fs.mkdir(fakeHome, { recursive: true })
    await fs.mkdir(watchedRepo, { recursive: true })
    await fs.writeFile(historyPath, "# history\n", "utf8")
    await fs.writeFile(launchctlLog, "", "utf8")
    await runGit(["init", repoRoot], repoRoot)

    const initResult = await runBtrain(["init", repoRoot], repoRoot)
    assert.equal(initResult.code, 0, initResult.stderr)

    const result = await runShellScript(
      path.join(repoRoot, "scripts", "install-handoff-history-launch-agent.sh"),
      [],
      repoRoot,
      {
        CODEX_HOME: codexHome,
        HOME: fakeHome,
        PATH: `${fakeBinDir}:${process.env.PATH || ""}`,
        FAKE_LAUNCHCTL_LOG: launchctlLog,
        HANDOFF_HISTORY_PATH_OVERRIDE: historyPath,
        WATCH_REPO_PATH_OVERRIDE: watchedRepo,
      },
    )

    assert.equal(result.code, 0, result.stderr)
    await assert.doesNotReject(fs.access(expectedConfigPath), "expected generic config path should exist")
    await assert.doesNotReject(fs.access(expectedWatchListPath), "expected generic watch list should exist")
    await assert.doesNotReject(fs.access(expectedPlistPath), "expected generic plist should exist")

    const config = await fs.readFile(expectedConfigPath, "utf8")
    const watchList = await fs.readFile(expectedWatchListPath, "utf8")
    const plist = await fs.readFile(expectedPlistPath, "utf8")
    const launchctlCalls = await fs.readFile(launchctlLog, "utf8")

    assert.ok(config.includes(`HANDOFF_HISTORY_PATH=${historyPath}`), config)
    assert.ok(watchList.includes(watchedRepo), watchList)
    assert.ok(plist.includes("<string>com.codeslp.handoff-history.mech-ai-demo</string>"), plist)
    assert.match(launchctlCalls, /bootstrap gui\/\d+ .*com\.codeslp\.handoff-history\.mech-ai-demo\.plist/)
    assert.doesNotMatch(launchctlCalls, /ai-sales-brain-train/)
  })
})

// ──────────────────────────────────────────────
// Regression: prose Base field with embedded SHA
// ──────────────────────────────────────────────

describe("needs-review with human-readable Base field", () => {
  let tmpDir

  before(async () => {
    tmpDir = await makeTmpDir()
    await runGit(["init", tmpDir], tmpDir)
    await configureGitIdentity(tmpDir)
    await runBtrain(["init", tmpDir], tmpDir)

    // Create an initial commit so we have a base ref
    await fs.writeFile(path.join(tmpDir, "README.md"), "# test\n", "utf8")
    await runGit(["add", "."], tmpDir)
    await runGit(["commit", "-m", "initial"], tmpDir)
  })

  after(async () => {
    await rmDir(tmpDir)
  })

  it("accepts a prose Base string containing an embedded short SHA when locked files have a diff", async () => {
    // Get the current HEAD short SHA to embed in the prose Base field
    const { stdout: baseShortSha } = await runGit(["rev-parse", "--short", "HEAD"], tmpDir)

    // Claim a lane with locked files
    let result = await runBtrain(
      [
        "handoff", "claim",
        "--repo", tmpDir,
        "--lane", "a",
        "--task", "Prose base regression test",
        "--owner", "WriterBot",
        "--reviewer", "ReviewerBot",
        "--files", "src/",
      ],
      tmpDir,
    )
    assert.equal(result.code, 0, result.stderr)

    // Create a file change in the locked path and commit it
    await fs.mkdir(path.join(tmpDir, "src"), { recursive: true })
    await fs.writeFile(path.join(tmpDir, "src", "feature.ts"), "export const x = 1;\n", "utf8")
    await runGit(["add", "src/feature.ts"], tmpDir)
    await runGit(["commit", "-m", "add feature"], tmpDir)

    // Attempt needs-review with a human-readable Base string (not a bare ref)
    // This is the bug: the prose string "Branch foo forked at abc1234" fails git rev-parse
    const proseBase = `Branch 001-source-references forked from main at ${baseShortSha}. Plan commits: abc1234, def5678.`
    result = await runBtrain(
      [
        ...buildNeedsReviewArgs(tmpDir, {
          actor: "WriterBot",
          base: proseBase,
          changed: ["src/feature.ts - added feature"],
          verification: ["npm test"],
          gap: ["None"],
          why: ["Testing prose base field."],
          reviewAsk: ["Verify the diff check works."],
        }),
        "--lane", "a",
      ],
      tmpDir,
    )

    // BUG: This currently fails with "reviewable diff in locked files"
    // because listDiffPathsFromBase passes the full prose string to git rev-parse
    assert.equal(result.code, 0, `Expected success but got: ${result.stderr}`)
    assert.ok(result.stdout.includes("status: needs-review"), result.stdout)
  })
})

describe("needs-review for work committed before lane claim", () => {
  it("directs the owner to supply the real pre-work base", async () => {
    const tmpDir = await makeTmpDir()

    try {
      await runGit(["init", tmpDir], tmpDir)
      await configureGitIdentity(tmpDir)
      await runBtrain(["init", tmpDir], tmpDir)
      await fs.mkdir(path.join(tmpDir, "src"), { recursive: true })
      await fs.writeFile(path.join(tmpDir, "src", "feature.ts"), "export const before = true\n", "utf8")
      await runGit(["add", "."], tmpDir)
      await runGit(["commit", "-m", "initial"], tmpDir)
      const { stdout: preWorkBase } = await runGit(["rev-parse", "HEAD"], tmpDir)

      await fs.writeFile(path.join(tmpDir, "src", "feature.ts"), "export const after = true\n", "utf8")
      await runGit(["add", "src/feature.ts"], tmpDir)
      await runGit(["commit", "-m", "finish feature before claim"], tmpDir)

      let result = await runBtrain(
        [
          "handoff", "claim",
          "--repo", tmpDir,
          "--lane", "a",
          "--task", "Review pre-claim work",
          "--owner", "WriterBot",
          "--reviewer", "ReviewerBot",
          "--files", "src/feature.ts",
          "--base", "HEAD",
        ],
        tmpDir,
      )
      assert.equal(result.code, 0, result.stderr)

      const reviewContext = {
        actor: "WriterBot",
        changed: ["src/feature.ts - feature completed before the lane was claimed"],
        verification: ["node --test test/core.test.mjs"],
        gap: ["None"],
        why: ["The committed feature is ready for review."],
        reviewAsk: ["Verify the pre-claim commit against its real base."],
      }
      result = await runBtrain(
        [
          ...buildNeedsReviewArgs(tmpDir, {
            ...reviewContext,
            base: "",
          }),
          "--lane", "a",
        ],
        tmpDir,
      )

      assert.notEqual(result.code, 0)
      assert.match(result.stderr, /reviewable diff in locked files/)
      assert.match(result.stderr, /--base "<pre-work-ref>"/)

      result = await runBtrain(
        [
          ...buildNeedsReviewArgs(tmpDir, {
            ...reviewContext,
            base: preWorkBase.trim(),
          }),
          "--lane", "a",
        ],
        tmpDir,
      )

      assert.equal(result.code, 0, result.stderr)
      assert.match(result.stdout, /status: needs-review/)
    } finally {
      await rmDir(tmpDir)
    }
  })
})

describe("needs-review changed-path counting", () => {
  it("requires code-simplifier for the union of committed and uncommitted locked paths", async () => {
    const tmpDir = await makeTmpDir()

    try {
      await runGit(["init", tmpDir], tmpDir)
      await configureGitIdentity(tmpDir)
      await runBtrain(["init", tmpDir], tmpDir)
      await fs.mkdir(path.join(tmpDir, "src"), { recursive: true })
      await fs.writeFile(path.join(tmpDir, "src", "committed.ts"), "export const committed = 0\n", "utf8")
      await fs.writeFile(path.join(tmpDir, "src", "uncommitted.ts"), "export const uncommitted = 0\n", "utf8")
      await runGit(["add", "."], tmpDir)
      await runGit(["commit", "-m", "initial"], tmpDir)
      const { stdout: base } = await runGit(["rev-parse", "HEAD"], tmpDir)

      let result = await runBtrain(
        [
          "handoff",
          "claim",
          "--repo",
          tmpDir,
          "--lane",
          "a",
          "--task",
          "Count disjoint changed paths",
          "--owner",
          "WriterBot",
          "--reviewer",
          "ReviewerBot",
          "--files",
          "src/committed.ts,src/uncommitted.ts",
        ],
        tmpDir,
      )
      assert.equal(result.code, 0, result.stderr)

      await fs.writeFile(path.join(tmpDir, "src", "committed.ts"), "export const committed = 1\n", "utf8")
      await runGit(["add", "src/committed.ts"], tmpDir)
      await runGit(["commit", "-m", "change committed path"], tmpDir)
      await fs.writeFile(path.join(tmpDir, "src", "uncommitted.ts"), "export const uncommitted = 1\n", "utf8")

      result = await runBtrain(
        [
          ...buildNeedsReviewArgs(tmpDir, {
            actor: "WriterBot",
            base,
            changed: ["src/committed.ts - committed change", "src/uncommitted.ts - uncommitted change"],
            verification: ["node --test test/core.test.mjs"],
            gap: ["None"],
            why: ["Both locked paths changed."],
            reviewAsk: ["Verify the changed-path union."],
          }),
          "--lane",
          "a",
        ],
        tmpDir,
      )

      assert.notEqual(result.code, 0)
      assert.match(result.stderr, /code-simplifier pass \(required for multi-file changes\)/)
    } finally {
      await rmDir(tmpDir)
    }
  })
})

// ──────────────────────────────────────────────
// withFileLock — atomic file locking primitive
// ──────────────────────────────────────────────

describe("withFileLock", () => {
  let tmpDir

  before(async () => {
    tmpDir = await makeTmpDir()
  })

  after(async () => {
    await rmDir(tmpDir)
  })

  it("serializes concurrent operations on the same lock", async () => {
    const lockPath = path.join(tmpDir, "test.lock")
    const log = []

    const task = async (id, delayMs) => {
      await withFileLock(lockPath, async () => {
        log.push(`${id}:enter`)
        await new Promise((r) => setTimeout(r, delayMs))
        log.push(`${id}:exit`)
      })
    }

    // Launch two tasks concurrently — one must wait for the other
    await Promise.all([task("A", 100), task("B", 10)])

    // Assert serialization (no interleaving), not ordering —
    // Promise.all does not guarantee which task acquires the lock first
    assert.equal(log.length, 4)
    const first = log[0].split(":")[0]
    const second = log[2].split(":")[0]
    assert.equal(log[0], `${first}:enter`)
    assert.equal(log[1], `${first}:exit`)
    assert.equal(log[2], `${second}:enter`)
    assert.equal(log[3], `${second}:exit`)
    assert.notEqual(first, second, "Both tasks should have run")
  })

  it("cleans up lockfile after completion", async () => {
    const lockPath = path.join(tmpDir, "cleanup.lock")
    await withFileLock(lockPath, async () => {})

    // Lockfile should be removed
    const exists = await fs.access(lockPath).then(() => true, () => false)
    assert.equal(exists, false, "Lockfile should be cleaned up after release")
  })

  it("cleans up lockfile after error", async () => {
    const lockPath = path.join(tmpDir, "error.lock")
    await assert.rejects(
      withFileLock(lockPath, async () => { throw new Error("test") }),
      { message: "test" },
    )

    const exists = await fs.access(lockPath).then(() => true, () => false)
    assert.equal(exists, false, "Lockfile should be cleaned up after error")
  })

  it("leaves an old-format lockfile in place when it cannot identify its owner", async () => {
    const lockPath = path.join(tmpDir, "stale.lock")
    await fs.writeFile(lockPath, "stale")
    const past = new Date(Date.now() - 31_000)
    await fs.utimes(lockPath, past, past)

    await assert.rejects(withFileLock(lockPath, () => assert.fail("entered with a legacy owner"), { timeoutMs: 150 }), /legacy lockfile/)
    assert.equal(await fs.readFile(lockPath, "utf8"), "stale")
    assert.ok(!(await fs.readdir(tmpDir)).some((name) => name.startsWith("stale.lock.pending-")))

    await fs.unlink(lockPath)
    await withFileLock(lockPath, async () => assert.ok((await fs.stat(lockPath)).isDirectory()))
  })

  it("acquires a lock after an interrupted release leaves an empty directory", async () => {
    const lockPath = path.join(tmpDir, "empty.lock")
    await fs.mkdir(lockPath)
    await withFileLock(lockPath, async () => assert.equal((await fs.readdir(lockPath)).length, 1))
    await assert.rejects(fs.stat(lockPath), { code: "ENOENT" })
  })
})

// ──────────────────────────────────────────────
// Lock registry atomicity
// ──────────────────────────────────────────────

describe("lock registry atomicity", () => {
  let tmpDir

  before(async () => {
    tmpDir = await makeTmpDir()
    await runBtrain(["init", tmpDir, "--agent", "alice", "--agent", "bob"], tmpDir)
  })

  after(async () => {
    await rmDir(tmpDir)
  })

  it("concurrent claims on different lanes do not lose locks", async () => {
    // Both claims run concurrently; without locking, one would overwrite the other
    const [resultA, resultB] = await Promise.all([
      runBtrain([
        "handoff", "claim",
        "--lane", "a",
        "--task", "task A",
        "--owner", "alice",
        "--reviewer", "bob",
        "--files", "src/a/",
      ], tmpDir),
      runBtrain([
        "handoff", "claim",
        "--lane", "b",
        "--task", "task B",
        "--owner", "bob",
        "--reviewer", "alice",
        "--files", "src/b/",
      ], tmpDir),
    ])

    assert.equal(resultA.code, 0, `Lane A claim failed: ${resultA.stderr}`)
    assert.equal(resultB.code, 0, `Lane B claim failed: ${resultB.stderr}`)

    // Verify both sets of locks survived
    const locksResult = await runBtrain(["locks"], tmpDir)
    assert.ok(locksResult.stdout.includes("src/a/"), `Lane A lock missing: ${locksResult.stdout}`)
    assert.ok(locksResult.stdout.includes("src/b/"), `Lane B lock missing: ${locksResult.stdout}`)
  })
})

// ──────────────────────────────────────────────
// isLockExpired and lock TTL
// ──────────────────────────────────────────────

describe("lock TTL", () => {
  it("isLockExpired returns false for fresh locks", () => {
    const lock = { acquired_at: new Date().toISOString() }
    assert.equal(isLockExpired(lock, DEFAULT_LOCK_TTL_MS), false)
  })

  it("isLockExpired returns true for locks older than TTL", () => {
    const old = new Date(Date.now() - DEFAULT_LOCK_TTL_MS - 1000)
    const lock = { acquired_at: old.toISOString() }
    assert.equal(isLockExpired(lock, DEFAULT_LOCK_TTL_MS), true)
  })

  it("isLockExpired returns false for locks without acquired_at", () => {
    assert.equal(isLockExpired({}, DEFAULT_LOCK_TTL_MS), false)
  })

  it("doctor warns about TTL-expired locks", async () => {
    const tmpDir = await makeTmpDir()
    try {
      await runBtrain(["init", tmpDir, "--agent", "alice", "--agent", "bob"], tmpDir)

      // Claim a lane to create locks
      await runBtrain([
        "handoff", "claim",
        "--lane", "a",
        "--task", "old task",
        "--owner", "alice",
        "--reviewer", "bob",
        "--files", "src/old/",
      ], tmpDir)

      // Backdate the lock's acquired_at to exceed the 24h TTL
      const locksPath = path.join(tmpDir, ".btrain", "locks.json")
      const registry = JSON.parse(await fs.readFile(locksPath, "utf8"))
      const expired = new Date(Date.now() - DEFAULT_LOCK_TTL_MS - 3600000)
      for (const lock of registry.locks) {
        lock.acquired_at = expired.toISOString()
      }
      await fs.writeFile(locksPath, JSON.stringify(registry, null, 2) + "\n")

      // Doctor should warn about expired locks
      const result = await runBtrain(["doctor"], tmpDir)
      assert.ok(
        result.stdout.includes("TTL") || result.stdout.includes("expired") || result.stdout.includes("24h"),
        `Doctor should warn about expired locks: ${result.stdout}`,
      )
    } finally {
      await rmDir(tmpDir)
    }
  })

  it("doctor --repair auto-releases TTL-expired locks", async () => {
    const tmpDir = await makeTmpDir()
    try {
      await runBtrain(["init", tmpDir, "--agent", "alice", "--agent", "bob"], tmpDir)

      await runBtrain([
        "handoff", "claim",
        "--lane", "a",
        "--task", "stale task",
        "--owner", "alice",
        "--reviewer", "bob",
        "--files", "src/stale/",
      ], tmpDir)

      // Backdate locks
      const locksPath = path.join(tmpDir, ".btrain", "locks.json")
      const registry = JSON.parse(await fs.readFile(locksPath, "utf8"))
      const expired = new Date(Date.now() - DEFAULT_LOCK_TTL_MS - 3600000)
      for (const lock of registry.locks) {
        lock.acquired_at = expired.toISOString()
      }
      await fs.writeFile(locksPath, JSON.stringify(registry, null, 2) + "\n")

      // Repair should release expired locks
      const result = await runBtrain(["doctor", "--repair"], tmpDir)
      assert.ok(
        result.stdout.includes("expired") || result.stdout.includes("release"),
        `Doctor --repair should release expired locks: ${result.stdout}`,
      )

      // Verify locks are gone
      const afterRegistry = JSON.parse(await fs.readFile(locksPath, "utf8"))
      const laneLocks = afterRegistry.locks.filter((l) => l.lane === "a")
      assert.equal(laneLocks.length, 0, "Expired locks should be released after repair")
    } finally {
      await rmDir(tmpDir)
    }
  })

  it("enables, disables, removes, and prunes registered repos", async () => {
    const tmpDir = await makeTmpDir()
    const firstRepo = path.join(tmpDir, "first")
    const secondRepo = path.join(tmpDir, "second")
    try {
      await fs.mkdir(firstRepo)
      await fs.mkdir(secondRepo)
      assert.equal((await runBtrain(["init", firstRepo, "--agent", "alice"], tmpDir)).code, 0)
      assert.equal((await runBtrain(["init", secondRepo, "--agent", "alice"], tmpDir)).code, 0)

      assert.equal((await runBtrain(["repos", "disable", firstRepo], tmpDir)).code, 0)
      let repos = JSON.parse((await runBtrain(["repos", "--json"], tmpDir)).stdout)
      assert.equal(repos.find((repo) => repo.path === firstRepo)?.enabled, false)
      let statuses = JSON.parse((await runBtrain(["status", "--json"], tmpDir)).stdout)
      assert.equal(statuses.some((repo) => repo.path === firstRepo), false)

      assert.equal((await runBtrain(["repos", "enable", firstRepo], tmpDir)).code, 0)
      statuses = JSON.parse((await runBtrain(["status", "--json"], tmpDir)).stdout)
      assert.equal(statuses.some((repo) => repo.path === firstRepo), true)

      assert.equal((await runBtrain(["repos", "remove", firstRepo], tmpDir)).code, 0)
      repos = JSON.parse((await runBtrain(["repos", "--json"], tmpDir)).stdout)
      assert.equal(repos.some((repo) => repo.path === firstRepo), false)

      await fs.rm(secondRepo, { recursive: true, force: true })
      const prune = await runBtrain(["repos", "prune"], tmpDir)
      assert.match(prune.stdout, /Pruned 1 missing repo\./)
      repos = JSON.parse((await runBtrain(["repos", "--json"], tmpDir)).stdout)
      assert.equal(repos.length, 0)
    } finally {
      await rmDir(tmpDir)
    }
  })
})

// ──────────────────────────────────────────────
// Force-release TOCTOU (spec 002 v1.1.2 / spec 006 FR-2c/FR-2d)
// ──────────────────────────────────────────────

describe("force-release audit is atomic with the registry mutation", () => {
  let tmpDir

  before(async () => {
    tmpDir = await makeTmpDir()
    const { execFile } = await import("node:child_process")
    const { promisify } = await import("node:util")
    const exec = promisify(execFile)
    await exec("git", ["init", tmpDir])
    await runBtrain(["init", tmpDir], tmpDir)
  })

  after(async () => {
    await rmDir(tmpDir)
  })

  it("keeps locks when the lane turns active between the audit check and the release", async () => {
    const locksPath = path.join(tmpDir, ".btrain", "locks.json")

    // Fixture: lane b is INACTIVE but still carries lock coverage (stale
    // locks). Stale cleanup is legitimately override-free, so the audit
    // check inside release-lane passes.
    await fs.writeFile(
      locksPath,
      JSON.stringify(
        { locks: [{ path: "src/", lane: "b", owner: "Codex", acquired_at: new Date().toISOString() }] },
        null,
        2,
      ),
    )

    let releasePromise
    // Hold the registry lockfile so release-lane stalls between its audit
    // check and its mutation — precisely the TOCTOU window.
    await withFileLock(locksPath + ".lock", async () => {
      releasePromise = runBtrain(
        ["locks", "release-lane", "--repo", tmpDir, "--lane", "b"],
        tmpDir,
      )
      // Let release-lane read lane b's status (inactive → no override).
      await new Promise((resolve) => setTimeout(resolve, 800))

      // Another agent brings lane b back to active. Writing the handoff
      // state never touches the registry lockfile, so it lands while
      // release-lane is stalled.
      const handoffB = path.join(tmpDir, ".claude", "collab", "HANDOFF_B.md")
      const before = await fs.readFile(handoffB, "utf8")
      await fs.writeFile(handoffB, before.replace(/^Status:.*$/m, "Status: in-progress"))
      assert.match(await fs.readFile(handoffB, "utf8"), /^Status: in-progress$/m)
    })

    const released = await releasePromise

    const registry = JSON.parse(await fs.readFile(locksPath, "utf8"))
    const laneBLocks = registry.locks.filter((lock) => lock.lane === "b")

    assert.ok(
      laneBLocks.length > 0,
      "lane b was active before the mutation, so its locks must survive without an audited force-release override",
    )
    assert.notEqual(released.code, 0, `release-lane must fail once lane b is active: ${released.stdout}`)
    assert.ok(/force-release/.test(released.stderr), released.stderr)
  })
})

// ──────────────────────────────────────────────
// Claim publication atomicity (lock-atomicity review finding)
// ──────────────────────────────────────────────

describe("claim publication is atomic with lock acquisition", () => {
  let tmpDir

  before(async () => {
    tmpDir = await makeTmpDir()
    const { execFile } = await import("node:child_process")
    const { promisify } = await import("node:util")
    const exec = promisify(execFile)
    await exec("git", ["init", tmpDir])
    await configureGitIdentity(tmpDir)
    await runBtrain(["init", tmpDir], tmpDir)
    await enableLanes(tmpDir)
    await runBtrain(["init", tmpDir], tmpDir)
  })

  after(async () => {
    await rmDir(tmpDir)
  })

  it("does not let an audited release drop the locks of a claim still publishing", async () => {
    // acquireLocks and the in-progress publication were two phases. A
    // release landing between them read an idle lane, skipped the override,
    // and dropped the freshly acquired locks while the claim still reported
    // success.
    const locksPath = path.join(tmpDir, ".btrain", "locks.json")
    let claim
    let release

    // Park both processes on the registry mutex so the release resumes the
    // instant the claim's acquireLocks lets go — i.e. inside the window
    // before the claim publishes in-progress.
    await withFileLock(locksPath + ".lock", async () => {
      claim = runBtrain(
        [
          "handoff", "claim", "--repo", tmpDir, "--lane", "b",
          "--task", "atomic claim", "--owner", "Codex", "--reviewer", "Claude",
          "--files", "src/b/",
        ],
        tmpDir,
      )
      // Give the claim a head start so it is first in the retry queue.
      await new Promise((resolve) => setTimeout(resolve, 400))
      release = runBtrain(["locks", "release-lane", "--repo", tmpDir, "--lane", "b"], tmpDir)
      await new Promise((resolve) => setTimeout(resolve, 400))
    })

    await release
    const claimResult = await claim
    assert.equal(claimResult.code, 0, claimResult.stderr)

    const registry = JSON.parse(await fs.readFile(path.join(tmpDir, ".btrain", "locks.json"), "utf8"))
    const laneBLocks = registry.locks.filter((lock) => lock.lane === "b")
    assert.ok(
      laneBLocks.length > 0,
      "the claim reported success, so a concurrent audited release must not have dropped its locks",
    )
  })

  it("allows only one concurrent claim of the same lane to publish", async () => {
    const repoRoot = await makeTmpDir()
    try {
      await runGit(["init"], repoRoot)
      await configureGitIdentity(repoRoot)
      await runBtrain(["init", repoRoot], repoRoot)
      await enableLanes(repoRoot)
      await runBtrain(["init", repoRoot], repoRoot)

      const locksPath = path.join(repoRoot, ".btrain", "locks.json")
      let firstClaim
      let secondClaim
      await withFileLock(locksPath + ".lock", async () => {
        firstClaim = runBtrain([
          "handoff", "claim", "--repo", repoRoot, "--lane", "a",
          "--task", "first claim", "--owner", "Claude", "--reviewer", "Codex",
          "--files", "src/first/",
        ], repoRoot)
        await new Promise((resolve) => setTimeout(resolve, 400))
        secondClaim = runBtrain([
          "handoff", "claim", "--repo", repoRoot, "--lane", "a",
          "--task", "second claim", "--owner", "Codex", "--reviewer", "Claude",
          "--files", "src/second/",
        ], repoRoot)
        await new Promise((resolve) => setTimeout(resolve, 400))
      })

      const results = await Promise.all([firstClaim, secondClaim])
      assert.equal(
        results.filter((result) => result.code === 0).length,
        1,
        `exactly one claim may publish: ${JSON.stringify(results)}`,
      )

      const handoff = await fs.readFile(
        path.join(repoRoot, ".claude", "collab", "HANDOFF_A.md"),
        "utf8",
      )
      const registry = JSON.parse(await fs.readFile(locksPath, "utf8"))
      const laneLocks = registry.locks.filter((lock) => lock.lane === "a")
      const firstWon = handoff.includes("Task: first claim")
      assert.equal(firstWon || handoff.includes("Task: second claim"), true)
      assert.deepEqual(
        laneLocks.map((lock) => lock.path),
        [firstWon ? "src/first/" : "src/second/"],
      )
    } finally {
      await rmDir(repoRoot)
    }
  })
})

describe("request-changes publication is atomic with transition validation", () => {
  it("waits for the registry lock and rejects a stale needs-review snapshot", async () => {
    const repoRoot = await makeTmpDir()
    try {
      await runGit(["init"], repoRoot)
      await configureGitIdentity(repoRoot)
      await runBtrain(["init", repoRoot], repoRoot)
      await enableLanes(repoRoot)
      await runBtrain(["init", repoRoot], repoRoot)

      let result = await runBtrain([
        "handoff", "claim", "--repo", repoRoot, "--lane", "a",
        "--task", "review race", "--owner", "Claude", "--reviewer", "Codex",
        "--files", "src/race/",
      ], repoRoot)
      assert.equal(result.code, 0, result.stderr)
      result = await runBtrain([
        "handoff", "update", "--repo", repoRoot, "--lane", "a",
        "--status", "needs-review", "--actor", "Claude", "--no-dispatch",
        "--base", "HEAD", "--preflight", "reviewed",
        "--changed", "src/race/", "--verification", "focused repro",
        "--gap", "Full suite remains for the final verification pass",
        "--why", "exercise request-changes race", "--review-ask", "check transition",
      ], repoRoot)
      assert.equal(result.code, 0, result.stderr)

      const locksPath = path.join(repoRoot, ".btrain", "locks.json")
      const handoffPath = path.join(repoRoot, ".claude", "collab", "HANDOFF_A.md")
      let requestChanges
      let settledBeforeRelease = false
      let settledWhileLocked
      await withFileLock(locksPath + ".lock", async () => {
        requestChanges = runBtrain([
          "handoff", "request-changes", "--repo", repoRoot, "--lane", "a",
          "--summary", "stale review", "--reason-code", "spec-mismatch",
          "--actor", "Codex",
        ], repoRoot).then((commandResult) => {
          settledBeforeRelease = true
          return commandResult
        })
        await new Promise((resolve) => setTimeout(resolve, 800))
        settledWhileLocked = settledBeforeRelease

        const before = await fs.readFile(handoffPath, "utf8")
        await fs.writeFile(handoffPath, before.replace(/^Status:.*$/m, "Status: ready-for-pr"))
      })

      result = await requestChanges
      assert.equal(
        settledWhileLocked,
        false,
        `request-changes must publish under the registry lock: ${JSON.stringify(result)}`,
      )
      assert.notEqual(result.code, 0, result.stdout)
      assert.match(result.stderr, /ready-for-pr|cannot transition/i)
      const after = await fs.readFile(handoffPath, "utf8")
      assert.match(after, /^Status: ready-for-pr$/m)
      assert.doesNotMatch(after, /^Status: changes-requested$/m)
    } finally {
      await rmDir(repoRoot)
    }
  })
})

describe("lane resolve state source", () => {
  it("returns a structured error when a lane update targets a missing handoff file", async () => {
    const repoRoot = await makeTmpDir()
    try {
      await runGit(["init"], repoRoot)
      await runBtrain(["init", repoRoot], repoRoot)
      await enableLanes(repoRoot)
      await runBtrain(["init", repoRoot], repoRoot)

      await fs.rm(path.join(repoRoot, ".claude", "collab", "HANDOFF_A.md"))
      const result = await runBtrain([
        "handoff", "update", "--repo", repoRoot, "--lane", "a",
        "--task", "must not recreate missing state", "--actor", "Claude",
      ], repoRoot)

      assert.notEqual(result.code, 0, result.stdout)
      assert.match(result.stderr, /handoff file.*missing|missing.*handoff file/i)
      assert.match(result.stderr, /btrain doctor/i)
      await assert.rejects(
        fs.access(path.join(repoRoot, ".claude", "collab", "HANDOFF_A.md")),
        { code: "ENOENT" },
      )
    } finally {
      await rmDir(repoRoot)
    }
  })

  it("rejects a missing lane handoff file without releasing its locks", async () => {
    const repoRoot = await makeTmpDir()
    try {
      await runGit(["init"], repoRoot)
      await runBtrain(["init", repoRoot], repoRoot)
      await enableLanes(repoRoot)
      await runBtrain(["init", repoRoot], repoRoot)
      const claim = await runBtrain([
        "handoff", "claim", "--repo", repoRoot, "--lane", "a",
        "--task", "missing lane source", "--owner", "Claude", "--reviewer", "Codex",
        "--files", "src/missing.ts",
      ], repoRoot)
      assert.equal(claim.code, 0, claim.stderr)

      await fs.rm(path.join(repoRoot, ".claude", "collab", "HANDOFF_A.md"))
      const result = await runBtrain([
        "handoff", "resolve", "--repo", repoRoot, "--lane", "a",
        "--summary", "must not resolve", "--actor", "Codex",
      ], repoRoot)

      assert.notEqual(result.code, 0, result.stdout)
      assert.match(result.stderr, /handoff file.*missing|missing.*handoff file/i)
      const locks = JSON.parse(await fs.readFile(path.join(repoRoot, ".btrain", "locks.json"), "utf8"))
      assert.ok(locks.locks.some((lock) => lock.lane === "a"))
    } finally {
      await rmDir(repoRoot)
    }
  })

  it("revalidates peer resolve after acquiring the registry lock", async () => {
    const repoRoot = await makeTmpDir()
    try {
      await runGit(["init"], repoRoot)
      await configureGitIdentity(repoRoot)
      await runBtrain(["init", repoRoot], repoRoot)
      await enableLanes(repoRoot)
      await runBtrain(["init", repoRoot], repoRoot)
      await enablePrFlow(repoRoot)
      const claim = await runBtrain([
        "handoff", "claim", "--repo", repoRoot, "--lane", "a",
        "--task", "resolve race", "--owner", "Claude", "--reviewer", "Codex",
        "--files", "src/race.ts",
      ], repoRoot)
      assert.equal(claim.code, 0, claim.stderr)
      const review = await runBtrain([
        "handoff", "update", "--repo", repoRoot, "--lane", "a",
        "--status", "needs-review", "--actor", "Claude", "--no-dispatch",
        "--base", "HEAD", "--preflight", "reviewed",
        "--changed", "src/race.ts", "--verification", "focused repro",
        "--gap", "Full suite remains for the final verification pass",
        "--why", "exercise resolve race", "--review-ask", "check transition",
      ], repoRoot)
      assert.equal(review.code, 0, review.stderr)

      const locksPath = path.join(repoRoot, ".btrain", "locks.json")
      const handoffPath = path.join(repoRoot, ".claude", "collab", "HANDOFF_A.md")
      let resolvePromise
      await withFileLock(locksPath + ".lock", async () => {
        resolvePromise = runBtrain([
          "handoff", "resolve", "--repo", repoRoot, "--lane", "a",
          "--summary", "approve stale snapshot", "--actor", "Codex",
        ], repoRoot)
        await new Promise((resolve) => setTimeout(resolve, 800))

        const before = await fs.readFile(handoffPath, "utf8")
        await fs.writeFile(handoffPath, before.replace(/^Status:.*$/m, "Status: changes-requested"))
      })

      const result = await resolvePromise
      assert.notEqual(result.code, 0, result.stdout)
      assert.match(result.stderr, /changes-requested|cannot transition/i)
      const after = await fs.readFile(handoffPath, "utf8")
      assert.match(after, /^Status: changes-requested$/m)
      assert.doesNotMatch(after, /^Status: ready-for-pr$/m)
    } finally {
      await rmDir(repoRoot)
    }
  })

  it("rejects a reviewer reassignment that occurs while peer resolve waits for the registry lock", async () => {
    const repoRoot = await makeTmpDir()
    try {
      await runGit(["init"], repoRoot)
      await configureGitIdentity(repoRoot)
      await runBtrain(["init", repoRoot], repoRoot)
      await enableLanes(repoRoot)
      await runBtrain(["init", repoRoot], repoRoot)
      await enablePrFlow(repoRoot)
      const claim = await runBtrain([
        "handoff", "claim", "--repo", repoRoot, "--lane", "a",
        "--task", "reviewer race", "--owner", "Claude", "--reviewer", "Codex",
        "--files", "src/reviewer-race.ts",
      ], repoRoot)
      assert.equal(claim.code, 0, claim.stderr)
      const review = await runBtrain([
        "handoff", "update", "--repo", repoRoot, "--lane", "a",
        "--status", "needs-review", "--actor", "Claude", "--no-dispatch",
        "--base", "HEAD", "--preflight", "reviewed",
        "--changed", "src/reviewer-race.ts", "--verification", "focused repro",
        "--gap", "Full suite remains for the final verification pass",
        "--why", "exercise reviewer reassignment race", "--review-ask", "check authority",
      ], repoRoot)
      assert.equal(review.code, 0, review.stderr)

      const locksPath = path.join(repoRoot, ".btrain", "locks.json")
      const handoffPath = path.join(repoRoot, ".claude", "collab", "HANDOFF_A.md")
      let resolvePromise
      await withFileLock(locksPath + ".lock", async () => {
        resolvePromise = runBtrain([
          "handoff", "resolve", "--repo", repoRoot, "--lane", "a",
          "--summary", "approve stale reviewer snapshot", "--actor", "Codex",
        ], repoRoot)
        await new Promise((resolve) => setTimeout(resolve, 800))

        const before = await fs.readFile(handoffPath, "utf8")
        await fs.writeFile(handoffPath, before.replace(/^Peer Reviewer:.*$/m, "Peer Reviewer: Gemini"))
      })

      const result = await resolvePromise
      assert.notEqual(result.code, 0, result.stdout)
      assert.match(result.stderr, /reviewer[\s\S]*changed|changed[\s\S]*reviewer/i)
      assert.doesNotMatch(result.stderr, /No transition row matches/)
      const after = await fs.readFile(handoffPath, "utf8")
      assert.match(after, /^Status: needs-review$/m)
      assert.match(after, /^Peer Reviewer: Gemini$/m)
    } finally {
      await rmDir(repoRoot)
    }
  })

  it("revalidates terminal resolve before releasing locks", async () => {
    const repoRoot = await makeTmpDir()
    try {
      await runGit(["init"], repoRoot)
      await configureGitIdentity(repoRoot)
      await runBtrain(["init", repoRoot], repoRoot)
      await enableLanes(repoRoot)
      await runBtrain(["init", repoRoot], repoRoot)
      const claim = await runBtrain([
        "handoff", "claim", "--repo", repoRoot, "--lane", "a",
        "--task", "terminal resolve race", "--owner", "Claude", "--reviewer", "Codex",
        "--files", "src/terminal-race.ts",
      ], repoRoot)
      assert.equal(claim.code, 0, claim.stderr)

      const locksPath = path.join(repoRoot, ".btrain", "locks.json")
      const handoffPath = path.join(repoRoot, ".claude", "collab", "HANDOFF_A.md")
      let resolvePromise
      await withFileLock(locksPath + ".lock", async () => {
        resolvePromise = runBtrain([
          "handoff", "resolve", "--repo", repoRoot, "--lane", "a",
          "--summary", "resolve stale terminal snapshot", "--actor", "Claude",
        ], repoRoot)
        await new Promise((resolve) => setTimeout(resolve, 800))

        const before = await fs.readFile(handoffPath, "utf8")
        await fs.writeFile(handoffPath, before.replace(/^Status:.*$/m, "Status: needs-review"))
      })

      const result = await resolvePromise
      assert.notEqual(result.code, 0, result.stdout)
      assert.match(result.stderr, /changed while the terminal resolve|needs-review|cannot transition/i)
      const after = await fs.readFile(handoffPath, "utf8")
      assert.match(after, /^Status: needs-review$/m)
      const registry = JSON.parse(await fs.readFile(locksPath, "utf8"))
      assert.ok(registry.locks.some((lock) => lock.lane === "a"))
    } finally {
      await rmDir(repoRoot)
    }
  })
})

// ──────────────────────────────────────────────
// Managed hook drift detection
// ──────────────────────────────────────────────

describe("btrain doctor detects stale managed hooks", () => {
  let tmpDir

  before(async () => {
    tmpDir = await makeTmpDir()
    const { execFile } = await import("node:child_process")
    const { promisify } = await import("node:util")
    const exec = promisify(execFile)
    await exec("git", ["init", tmpDir])
    await runBtrain(["init", tmpDir, "--hooks"], tmpDir)
  })

  after(async () => {
    await rmDir(tmpDir)
  })

  it("warns when an installed managed hook no longer matches the template", async () => {
    // A managed hook is generated, so improving the template silently leaves
    // every already-initialized repo running the old logic. Nothing detected
    // that, so a repo ran an outdated pre-commit gate indefinitely.
    const hookPath = path.join(tmpDir, ".git", "hooks", "pre-commit")
    const current = await fs.readFile(hookPath, "utf8")
    assert.ok(current.includes("# btrain:pre-commit-hook"), "expected a managed hook marker")

    const clean = await runBtrain(["doctor", "--repo", tmpDir], tmpDir)
    assert.ok(!/pre-commit.*differs/i.test(clean.stdout), `fresh install must not warn: ${clean.stdout}`)

    // Simulate an older generated revision that still carries the marker.
    await fs.writeFile(hookPath, "#!/bin/sh\n# btrain:pre-commit-hook\n# stale revision\nexit 0\n")

    const stale = await runBtrain(["doctor", "--repo", tmpDir], tmpDir)
    assert.match(
      stale.stdout,
      /pre-commit/i,
      "doctor must report the stale managed pre-commit hook",
    )
    assert.match(
      stale.stdout,
      /btrain hooks/,
      "the warning must name `btrain hooks` as the fix",
    )
  })

  it("covers every managed hook, not just pre-commit", async () => {
    // Install and drift detection read one shared registry of managed hooks.
    // Testing only pre-commit would let a hook be added to the installer and
    // missed by drift detection without any test noticing.
    const hookPath = path.join(tmpDir, ".git", "hooks", "pre-push")
    const current = await fs.readFile(hookPath, "utf8")
    assert.ok(current.includes("# btrain:pre-push-hook"), "expected a managed pre-push marker")

    await fs.writeFile(hookPath, "#!/bin/sh\n# btrain:pre-push-hook\n# stale revision\nexit 0\n")

    const stale = await runBtrain(["doctor", "--repo", tmpDir], tmpDir)
    assert.match(stale.stdout, /pre-push/i, "doctor must report the stale managed pre-push hook")

    // Restore so the shared fixture stays clean for any later assertion.
    await fs.writeFile(hookPath, current)
  })

  it("ignores a hook that does not carry the btrain marker", async () => {
    // Hooks without our marker belong to the user. Reporting them as stale
    // would tell people to overwrite their own work.
    const hookPath = path.join(tmpDir, ".git", "hooks", "pre-push")
    const managed = await fs.readFile(hookPath, "utf8")
    await fs.writeFile(hookPath, "#!/bin/sh\n# hand-written by the user\nexit 0\n")

    const result = await runBtrain(["doctor", "--repo", tmpDir], tmpDir)
    assert.ok(
      !/pre-push.*differs/i.test(result.stdout),
      `an unmarked hook is not btrain's to report: ${result.stdout}`,
    )

    await fs.writeFile(hookPath, managed)
  })

  it("warns when a managed hook is not executable", async () => {
    const hookPath = path.join(tmpDir, ".git", "hooks", "pre-commit")
    const managed = await fs.readFile(hookPath, "utf8")
    await fs.writeFile(hookPath, managed, { mode: 0o644 })
    await fs.chmod(hookPath, 0o644)

    const stale = await runBtrain(["doctor", "--repo", tmpDir], tmpDir)
    assert.match(stale.stdout, /pre-commit/i, "doctor must report a non-executable managed hook")
    assert.match(stale.stdout, /btrain hooks/, "the warning must name `btrain hooks` as the fix")

    await fs.chmod(hookPath, 0o755)
  })

  it("judges executability for the invoking user, not any permission class", async (t) => {
    // Mode 0655 (chmod u-x) keeps group/other execute bits, yet Git skips the
    // hook for the owning user. A "(mode & 0o111) !== 0" check calls it
    // healthy; an effective X_OK check does not. Root can execute anything,
    // so this case only means something for an unprivileged uid.
    if (typeof process.getuid === "function" && process.getuid() === 0) {
      t.skip("running as root: X_OK is always granted")
      return
    }
    // Earlier cases in this suite leave pre-commit with stale content; a
    // content mismatch is reported first, so reinstall the managed hooks to
    // isolate the permission check.
    const reinstalled = await runBtrain(["hooks", "--repo", tmpDir], tmpDir)
    assert.equal(reinstalled.code, 0, reinstalled.stderr)
    const hookPath = path.join(tmpDir, ".git", "hooks", "pre-commit")
    await fs.chmod(hookPath, 0o655)

    const stale = await runBtrain(["doctor", "--repo", tmpDir], tmpDir)
    assert.match(stale.stdout, /pre-commit.*not executable/i, "0655 must be reported as not executable for the owner")

    await fs.chmod(hookPath, 0o755)
    const clean = await runBtrain(["doctor", "--repo", tmpDir], tmpDir)
    assert.ok(!/pre-commit.*not executable/i.test(clean.stdout), clean.stdout)
  })
})

// ──────────────────────────────────────────────
// Claim atomicity: rollback when publication fails
// ──────────────────────────────────────────────

describe("a failed claim publication leaves no locks behind", () => {
  let tmpDir

  before(async () => {
    tmpDir = await makeTmpDir()
    const { execFile } = await import("node:child_process")
    const { promisify } = await import("node:util")
    const exec = promisify(execFile)
    await exec("git", ["init", tmpDir])
    await runBtrain(["init", tmpDir], tmpDir)
    await enableLanes(tmpDir)
    await runBtrain(["init", tmpDir], tmpDir)
  })

  after(async () => {
    await rmDir(tmpDir)
  })

  it("does not persist locks when the lane status cannot be published", async () => {
    // Locks are written to the registry before the lane status is published.
    // If publication fails, the lane ends up holding locks with no status
    // that authorizes them — the exact state an audited release treats as
    // stale, so its locks can then be dropped with no override.
    await assert.rejects(
      acquireLocks(tmpDir, "b", "Codex", ["src/b/"], {
        publishInsideLock: async () => {
          throw new Error("injected publication failure")
        },
      }),
      /injected publication failure/,
    )

    const registry = JSON.parse(await fs.readFile(path.join(tmpDir, ".btrain", "locks.json"), "utf8"))
    const laneBLocks = registry.locks.filter((lock) => lock.lane === "b")
    assert.equal(
      laneBLocks.length,
      0,
      "a claim that could not publish its status must not leave its locks in the registry",
    )
  })

  it("keeps the locks when the failure comes after the handoff was published", async () => {
    // updateHandoff writes the handoff file, then appends the workflow event.
    // A failure in the append happens after the commit point: the lane already
    // says in-progress with these locked files. Rolling the registry back
    // there would leave an active lane with an empty registry, and another
    // lane could claim the same paths. The event log path is made a plain
    // file so the append fails deterministically for any uid.
    const eventsDir = path.join(tmpDir, ".btrain", "events")
    await fs.rm(eventsDir, { recursive: true, force: true })
    await fs.writeFile(eventsDir, "not a directory\n")

    const claim = await runBtrain(
      [
        "handoff", "claim", "--repo", tmpDir, "--lane", "c",
        "--task", "event append will fail", "--owner", "Codex", "--reviewer", "Claude",
        "--files", "src/c/",
      ],
      tmpDir,
    )
    assert.notEqual(claim.code, 0, `claim must surface the event failure: ${claim.stdout}`)
    assert.match(claim.stderr, /published but its workflow event could not be recorded/, claim.stderr)

    const registry = JSON.parse(await fs.readFile(path.join(tmpDir, ".btrain", "locks.json"), "utf8"))
    const laneCLocks = registry.locks.filter((lock) => lock.lane === "c").map((lock) => lock.path)
    assert.deepStrictEqual(laneCLocks, ["src/c/"], "the published lane keeps its registry locks")

    const handoffC = await fs.readFile(path.join(tmpDir, ".claude", "collab", "HANDOFF_C.md"), "utf8")
    assert.match(handoffC, /^Status: in-progress$/m, "the handoff shows the published status")
    assert.match(handoffC, /^Locked Files: src\/c\/$/m, "the handoff lists the locked files the registry holds")

    await fs.rm(eventsDir, { force: true })
    await fs.mkdir(eventsDir, { recursive: true })
  })
})

// ──────────────────────────────────────────────
// project.toml: hyphenated bare keys and table headers
// ──────────────────────────────────────────────

describe("project.toml parser accepts hyphens in bare keys and table headers", () => {
  let tmpDir

  before(async () => {
    tmpDir = await makeTmpDir()
    await fs.mkdir(path.join(tmpDir, ".btrain"), { recursive: true })
    await fs.writeFile(
      path.join(tmpDir, ".btrain", "project.toml"),
      [
        "[project]",
        'name = "hyphen-keys"',
        "",
        "[pr_flow]",
        "enabled = true",
        'required_bots = ["gh-codex"]',
        "",
        "[pr_flow.bots.gh-codex]",
        'aliases = ["chatgpt-codex-connector[bot]"]',
        'request_body = "@codex review"',
        'poll-hint = "hyphenated bare key"',
        "",
      ].join("\n"),
    )
  })

  after(async () => {
    await rmDir(tmpDir)
  })

  it("reads a [pr_flow.bots.gh-codex] table instead of falling back to defaults", async () => {
    // TOML permits A-Za-z0-9_- in bare keys. The parser matched only
    // [A-Za-z0-9_.] in table headers, so a hyphenated bot table was skipped
    // and the bot silently reverted to default aliases and "@gh-codex review",
    // which the real GitHub bot never answers (spec 018).
    const config = await readProjectConfig(tmpDir)
    const prFlow = getPrFlowConfig(config)
    assert.deepStrictEqual(prFlow.requiredBots, ["gh-codex"])
    assert.deepStrictEqual(prFlow.bots["gh-codex"].aliases, ["chatgpt-codex-connector[bot]"])
    assert.equal(prFlow.bots["gh-codex"].requestBody, "@codex review")
    assert.equal(config.pr_flow.bots["gh-codex"]["poll-hint"], "hyphenated bare key")
  })
})

// ──────────────────────────────────────────────
// core.hooksPath that disables hooks
// ──────────────────────────────────────────────

describe("an explicit core.hooksPath equal to the repository root is a valid hooks dir", () => {
  it("installs there and doctor does not call the gates disabled", async () => {
    // Git accepts absolute or relative core.hooksPath values and runs an
    // executable root-level pre-commit. Only an EMPTY value or a non-directory
    // target means "hooks off"; a root path that happens to equal the
    // worktree root must not be misclassified as disabled.
    const tmpDir = await makeTmpDir()
    try {
      const { execFile } = await import("node:child_process")
      const { promisify } = await import("node:util")
      const exec = promisify(execFile)
      await exec("git", ["init", tmpDir])
      const realRoot = await fs.realpath(tmpDir)
      await exec("git", ["-C", tmpDir, "config", "core.hooksPath", realRoot])

      const init = await runBtrain(["init", tmpDir, "--hooks"], tmpDir)
      assert.equal(init.code, 0, init.stderr)
      const rootHook = await fs.readFile(path.join(realRoot, "pre-commit"), "utf8")
      assert.ok(rootHook.includes("# btrain:pre-commit-hook"), "managed hook must be installed at the configured root path")

      const doctor = await runBtrain(["doctor", "--repo", tmpDir], tmpDir)
      assert.ok(!/disables git hooks/i.test(doctor.stdout), doctor.stdout)
    } finally {
      await rmDir(tmpDir)
    }
  })
})

describe("core.hooksPath pathname expansion is honored", () => {
  it("tests the path git expands, so ~/dir installs there and ~/file disables", async () => {
    // Git expands `~` in core.hooksPath. Resolving the literal `~` under the
    // repository root misclassifies both cases: a real ~/shared-hooks directory
    // looks missing, and a ~/file target looks like a fresh directory to
    // create, so doctor stays silent and `btrain hooks` later hits a raw
    // filesystem error. HOME is redirected to the temp dir for the subprocess.
    const tmpDir = await makeTmpDir()
    try {
      const { execFile } = await import("node:child_process")
      const { promisify } = await import("node:util")
      const exec = promisify(execFile)
      const home = path.join(tmpDir, "home")
      await fs.mkdir(path.join(home, "shared-hooks"), { recursive: true })
      await fs.writeFile(path.join(home, "notdir"), "a file, not a hooks dir\n")
      const repo = path.join(tmpDir, "repo")
      await fs.mkdir(repo)
      await exec("git", ["init", repo])
      const env = { HOME: home }

      await exec("git", ["-C", repo, "config", "core.hooksPath", "~/shared-hooks"])
      const okInit = await runBtrain(["init", repo, "--hooks"], repo, env)
      assert.equal(okInit.code, 0, okInit.stderr)
      const installed = await fs.readFile(path.join(home, "shared-hooks", "pre-commit"), "utf8")
      assert.ok(installed.includes("# btrain:pre-commit-hook"), "hook must land in the expanded ~/shared-hooks")
      const okDoctor = await runBtrain(["doctor", "--repo", repo], repo, env)
      assert.ok(!/disables git hooks/i.test(okDoctor.stdout), okDoctor.stdout)

      await exec("git", ["-C", repo, "config", "core.hooksPath", "~/notdir"])
      const badDoctor = await runBtrain(["doctor", "--repo", repo], repo, env)
      assert.match(badDoctor.stdout, /core\.hooksPath.*disables git hooks/i, badDoctor.stdout)
      const badHooks = await runBtrain(["hooks", "--repo", repo], repo, env)
      assert.match(badHooks.stdout, /not installed.*core\.hooksPath/i, "btrain hooks must say the gate was not installed")
      assert.equal(await fs.stat(path.join(home, "notdir")).then((s) => s.isFile()), true, "the file target is untouched")
    } finally {
      await rmDir(tmpDir)
    }
  })
})

describe("managed hooks treat a disabling core.hooksPath as unavailable", () => {
  const cases = [
    { label: "empty value", value: "" },
    { label: "/dev/null", value: "/dev/null" },
  ]

  for (const { label, value } of cases) {
    it(`does not install into the worktree root or a device when core.hooksPath is ${label}`, async () => {
      // An empty core.hooksPath makes `git rev-parse --git-path hooks` print
      // "./", so joining hook filenames onto it writes executable pre-commit
      // and pre-push files into the repository root that Git never runs;
      // /dev/null used to surface as a raw EEXIST from mkdir. Both mean
      // "hooks are off", and doctor must say so.
      const tmpDir = await makeTmpDir()
      try {
        const { execFile } = await import("node:child_process")
        const { promisify } = await import("node:util")
        const exec = promisify(execFile)
        await exec("git", ["init", tmpDir])
        await exec("git", ["-C", tmpDir, "config", "core.hooksPath", value])

        const init = await runBtrain(["init", tmpDir, "--hooks"], tmpDir)
        assert.equal(init.code, 0, init.stderr)
        for (const name of ["pre-commit", "pre-push"]) {
          const atRoot = await fs.stat(path.join(tmpDir, name)).then(() => true, () => false)
          assert.equal(atRoot, false, `${name} must not be written into the worktree root`)
          const atDefault = await fs.readFile(path.join(tmpDir, ".git", "hooks", name), "utf8").catch(() => "")
          assert.ok(!atDefault.includes("# btrain:"), `${name} must not be written into the ignored default dir`)
        }

        const doctor = await runBtrain(["doctor", "--repo", tmpDir], tmpDir)
        assert.match(doctor.stdout, /core\.hooksPath.*disables git hooks/i, doctor.stdout)

        // `btrain hooks` must not report success while installing nothing.
        const hooks = await runBtrain(["hooks", "--repo", tmpDir], tmpDir)
        assert.match(hooks.stdout, /not installed.*core\.hooksPath disables git hooks/i, hooks.stdout)
        assert.notEqual(hooks.code, 0, "btrain hooks should exit non-zero when no gate was installed")
      } finally {
        await rmDir(tmpDir)
      }
    })
  }
})

// ──────────────────────────────────────────────
// Managed hooks follow core.hooksPath
// ──────────────────────────────────────────────

describe("managed hooks honor core.hooksPath", () => {
  let tmpDir

  before(async () => {
    tmpDir = await makeTmpDir()
    const { execFile } = await import("node:child_process")
    const { promisify } = await import("node:util")
    const exec = promisify(execFile)
    await exec("git", ["init", tmpDir])
    await exec("git", ["-C", tmpDir, "config", "core.hooksPath", ".githooks"])
    await runBtrain(["init", tmpDir, "--hooks"], tmpDir)
  })

  after(async () => {
    await rmDir(tmpDir)
  })

  it("installs into the directory git actually runs and detects drift there", async () => {
    // Git documents .git/hooks as the default only; core.hooksPath moves it.
    // Writing to .git/hooks in such a repo installs gates that never execute,
    // and doctor then reports a healthy repo whose gates are dead.
    const effectiveHook = path.join(tmpDir, ".githooks", "pre-commit")
    const installed = await fs.readFile(effectiveHook, "utf8")
    assert.ok(installed.includes("# btrain:pre-commit-hook"), "hook must be written under core.hooksPath")
    const defaultHook = path.join(tmpDir, ".git", "hooks", "pre-commit")
    const defaultContent = await fs.readFile(defaultHook, "utf8").catch(() => "")
    assert.ok(!defaultContent.includes("# btrain:pre-commit-hook"), "nothing managed lands in the ignored default dir")

    const clean = await runBtrain(["doctor", "--repo", tmpDir], tmpDir)
    assert.ok(!/pre-commit.*(differs|not executable)/i.test(clean.stdout), `fresh install must not warn: ${clean.stdout}`)

    await fs.writeFile(effectiveHook, "#!/bin/sh\n# btrain:pre-commit-hook\n# stale revision\nexit 0\n")
    const stale = await runBtrain(["doctor", "--repo", tmpDir], tmpDir)
    assert.match(stale.stdout, /pre-commit.*differs/i, "doctor must inspect the hooks under core.hooksPath")
  })
})
