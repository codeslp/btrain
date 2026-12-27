// Spec 018 FR-4: a view that can show a GitHub bot and a local agent together
// labels both, so `gh-codex` the bot is never read as `codex` the agent. The
// labels are display only: reason tags, the review-request marker and every
// JSON field keep the bare id (FR-5).
import "./helpers/session-env.mjs"
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import {
  applyPrStatusToHandoff,
  buildReviewRequestBody,
  formatPrStatusSummary,
  formatRequestedBotLine,
  runPrPoll,
  runPrStatus,
} from "../src/brain_train/pr-flow.mjs"
import { checkHandoff, claimHandoff, initRepo } from "../src/brain_train/core.mjs"

const execFileAsync = promisify(execFile)

function statusFixture(overrides = {}) {
  return {
    overall: "feedback",
    pr: {
      number: 42,
      title: "Label bots and agents",
      url: "https://github.com/o/r/pull/42",
      headShort: "abc1234",
      state: "OPEN",
    },
    bots: [{
      id: "gh-codex",
      state: "feedback",
      summary: "gh-codex review reported feedback on the current head",
      staleFeedbackCount: 0,
      feedback: [{ file: "src/brain_train/pr-flow.mjs", line: 7, body: "the guard releases another lane's lock" }],
    }],
    ...overrides,
  }
}

function lineAfter(rendered, prefix) {
  const lines = rendered.split("\n")
  const index = lines.findIndex((line) => line.startsWith(prefix))
  assert.ok(index >= 0, `expected a line starting with ${prefix}`)
  return lines[index + 1]
}

describe("btrain pr status labels bots and agents (spec 018 FR-4)", () => {
  it("labels the required-bots block, the feedback lines and the semantic lines", () => {
    const status = statusFixture({
      semantic: {
        mode: "assist",
        enabled: true,
        decisions: [{ bot: "gh-codex", prediction: "feedback", model: "custom-model", applied: true }],
      },
    })

    const rendered = formatPrStatusSummary(status)

    assert.match(rendered, /^ {2}- bot gh-codex: feedback — gh-codex review reported feedback on the current head$/m)
    assert.match(rendered, /^ {2}- bot gh-codex: feedback via custom-model; applied$/m)
    assert.match(rendered, /^ {2}- bot gh-codex src\/brain_train\/pr-flow\.mjs:7: the guard releases another lane's lock$/m)
    // No line may name a bot id without saying it is a bot.
    assert.doesNotMatch(rendered, /^ {2}- gh-codex/m)
  })

  it("labels the outside-lab clearance with the bot that cleared, and leaves a pending one alone", () => {
    const cleared = formatPrStatusSummary(statusFixture({
      overall: "ready-to-merge",
      outsideLab: { candidates: ["gh-unblocked"], clear: "gh-unblocked" },
    }))
    assert.match(cleared, /^outside-lab clearance: bot gh-unblocked$/m)

    const pending = formatPrStatusSummary(statusFixture({ outsideLab: { candidates: ["gh-unblocked"], clear: null } }))
    assert.match(pending, /^outside-lab clearance: pending$/m)
  })

  it("prints the lane owner as an agent on one line after the head line", () => {
    const rendered = formatPrStatusSummary(statusFixture(), { owner: "claude" })

    assert.equal(lineAfter(rendered, "head: "), "owner: agent claude")
    assert.equal(rendered.split("\n").filter((line) => line.startsWith("owner:")).length, 1)
    // The labels discriminate the two kinds in one view.
    assert.match(rendered, /^owner: agent claude$/m)
    assert.match(rendered, /^ {2}- bot gh-codex: /m)
  })

  it("prints no owner line when no owner is known", () => {
    for (const second of [undefined, {}, { owner: "" }, { owner: "   " }]) {
      const rendered = formatPrStatusSummary(statusFixture(), second)
      assert.doesNotMatch(rendered, /^owner:/m, `no owner line for ${JSON.stringify(second)}`)
    }
  })

  it("keeps the bot id bare in the review-request marker", () => {
    const body = buildReviewRequestBody({ id: "gh-codex", requestBody: "@gh-codex review" }, { laneId: "a" })

    assert.match(body, /<!-- btrain-pr-review bot=gh-codex lane=a -->/)
  })

  // `btrain pr poll --request-review` prints these lines under the status
  // view, so the posted request sits in the same view as the owner line.
  it("labels the bot a review request was posted to, and keeps the mention bare", () => {
    const line = formatRequestedBotLine({ bot: "gh-codex", body: "@gh-codex review" })

    assert.equal(line, "requested bot gh-codex: @gh-codex review")
  })
})

// A lane that can reach `changes-requested` from bot feedback: the status
// snapshot stands in for `btrain pr create`, which needs GitHub.
async function withFeedbackLane(prNumber, run) {
  const repoRoot = await fs.mkdtemp(path.join(os.tmpdir(), "btrain-pr-labels-"))
  const previousHome = process.env.BRAIN_TRAIN_HOME
  const previousAgent = process.env.BTRAIN_AGENT
  try {
    process.env.BRAIN_TRAIN_HOME = path.join(repoRoot, ".btrain-test-home")
    process.env.BTRAIN_AGENT = "Codex"
    await execFileAsync("git", ["init", repoRoot])
    await initRepo(repoRoot, { agent: ["Codex", "Claude"] })
    await fs.writeFile(path.join(repoRoot, "README.md"), "# labels\n", "utf8")
    await claimHandoff(repoRoot, {
      lane: "a",
      task: "Label bots",
      owner: "Codex",
      reviewer: "Claude",
      files: "README.md",
    })
    await seedPrReview(repoRoot, "a", prNumber)
    await run(repoRoot)
  } finally {
    if (previousHome === undefined) delete process.env.BRAIN_TRAIN_HOME
    else process.env.BRAIN_TRAIN_HOME = previousHome
    if (previousAgent === undefined) delete process.env.BTRAIN_AGENT
    else process.env.BTRAIN_AGENT = previousAgent
    await fs.rm(repoRoot, { recursive: true, force: true })
  }
}

async function seedPrReview(repoRoot, lane, prNumber) {
  const file = path.join(repoRoot, ".claude", "collab", `HANDOFF_${lane.toUpperCase()}.md`)
  const content = await fs.readFile(file, "utf8")
  const start = content.indexOf("## Current")
  assert.ok(start >= 0, "the handoff file has a Current section")
  const current = content.slice(start)
    .replace(/^Status: .*$/m, "Status: pr-review")
    .replace(/^Last Updated: /m, `PR: ${prNumber}\nLast Updated: `)
  await fs.writeFile(file, content.slice(0, start) + current)
}

async function laneA(repoRoot) {
  const handoff = await checkHandoff(repoRoot)
  return handoff.lanes ? handoff.lanes.find((lane) => lane._laneId === "a") : handoff.current
}

describe("PR feedback next actions label the bot (spec 018 FR-4)", () => {
  it("names the bot in the next action and keeps the reason tag bare", async () => {
    await withFeedbackLane("22", async (repoRoot) => {
      await applyPrStatusToHandoff(repoRoot, { lane: "a" }, {
        overall: "feedback",
        bots: [{ id: "gh-codex", state: "feedback" }],
        pr: { number: 22 },
      })

      const lane = await laneA(repoRoot)
      assert.equal(lane.status, "changes-requested")
      assert.match(lane.nextAction, /^Address bot gh-codex feedback on PR #22\./)
      assert.deepEqual(lane.reasonTags, ["gh-codex"])
    })
  })

  it("labels each bot when two bots reported feedback", async () => {
    await withFeedbackLane("23", async (repoRoot) => {
      await applyPrStatusToHandoff(repoRoot, { lane: "a" }, {
        overall: "feedback",
        bots: [
          { id: "gh-codex", state: "feedback" },
          { id: "gh-unblocked", state: "feedback" },
          { id: "gh-quiet", state: "waiting" },
        ],
        pr: { number: 23 },
      })

      const lane = await laneA(repoRoot)
      assert.match(lane.nextAction, /^Address bot gh-codex, bot gh-unblocked feedback on PR #23\./)
      assert.deepEqual(lane.reasonTags.sort(), ["gh-codex", "gh-unblocked"])
    })
  })
})

// `btrain pr status` and `btrain pr poll` both reach GitHub, so the lane's own
// bot view is exercised against a fake `gh` on PATH.
async function installFakeGh(root, pr) {
  const binDir = path.join(root, "fakebin")
  await fs.mkdir(binDir, { recursive: true })
  const q = (value) => JSON.stringify(value)
  await fs.writeFile(
    path.join(binDir, "gh"),
    `#!/bin/sh
if [ "$1" = "--version" ]; then echo "gh version 2.0.0 (fake)"; exit 0; fi
if [ "$1" = "api" ]; then echo "[]"; exit 0; fi
if [ "$1" = "pr" ] && [ "$2" = "view" ]; then echo ${q(JSON.stringify(pr))}; exit 0; fi
echo "fake gh: unsupported: $@" >&2
exit 1
`,
    { mode: 0o755 },
  )
  return binDir
}

async function withPath(binDir, fn) {
  const previous = process.env.PATH
  process.env.PATH = `${binDir}${path.delimiter}${previous}`
  try {
    return await fn()
  } finally {
    process.env.PATH = previous
  }
}

async function captureLog(fn) {
  const lines = []
  const previous = console.log
  console.log = (...args) => lines.push(args.join(" "))
  try {
    await fn()
  } finally {
    console.log = previous
  }
  return lines.join("\n")
}

const HEAD_SHA = "a".repeat(40)

async function withPrLane(run) {
  await withFeedbackLane("7", async (repoRoot) => {
    await fs.appendFile(
      path.join(repoRoot, ".btrain", "project.toml"),
      [
        "",
        "[pr_flow]",
        "enabled = true",
        'base = "main"',
        'required_bots = ["gh-codex"]',
        "",
        "[pr_flow.bots.gh-codex]",
        'aliases = ["chatgpt-codex-connector[bot]"]',
        'request_body = "@gh-codex review"',
        "",
      ].join("\n"),
    )
    await execFileAsync("git", ["-C", repoRoot, "remote", "add", "origin", "https://github.com/o/r.git"])
    const binDir = await installFakeGh(repoRoot, {
      number: 7,
      title: "Label bots and agents",
      url: "https://github.com/o/r/pull/7",
      state: "OPEN",
      isDraft: false,
      mergedAt: null,
      headRefOid: HEAD_SHA,
      headRefName: "feat/labels",
      baseRefName: "main",
      baseRefOid: "b".repeat(40),
    })
    await withPath(binDir, () => run(repoRoot))
  })
}

describe("both PR callers pass the lane owner (spec 018 FR-4)", () => {
  it("prints the labeled bot block and one owner line for `btrain pr status`", async () => {
    await withPrLane(async (repoRoot) => {
      const rendered = await captureLog(() => runPrStatus(repoRoot, { lane: "a" }))

      assert.match(rendered, /^ {2}- bot gh-codex: /m)
      assert.equal(lineAfter(rendered, "head: "), "owner: agent Codex")
    })
  })

  it("keeps the owner out of the JSON output", async () => {
    await withPrLane(async (repoRoot) => {
      const rendered = await captureLog(() => runPrStatus(repoRoot, { lane: "a", format: "json" }))
      const status = JSON.parse(rendered)

      assert.equal(status.owner, undefined)
      assert.equal(status.bots[0].id, "gh-codex")
      assert.doesNotMatch(rendered, /bot gh-codex/)
    })
  })

  it("prints the labeled bot block and one owner line for `btrain pr poll`", async () => {
    await withPrLane(async (repoRoot) => {
      const rendered = await captureLog(() => runPrPoll(repoRoot, { lane: "a" }))

      assert.match(rendered, /^ {2}- bot gh-codex: /m)
      assert.equal(lineAfter(rendered, "head: "), "owner: agent Codex")
    })
  })
})
