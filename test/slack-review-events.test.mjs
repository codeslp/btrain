import test from "node:test"
import assert from "node:assert/strict"
import { classifyWorkflowEvent, KIND_TABLE } from "../src/brain_train/slack/events.mjs"
import { renderReply, buildCardFields } from "../src/brain_train/slack/render.mjs"

test("render the review display without changing the stored status", () => {
  for (const display of ["in-review", "confirming-fix"]) {
    const lane = { status: "needs-review", review: { display, tier: "other-lab" } }
    assert.equal(buildCardFields(lane).status, display)
    assert.equal(lane.status, "needs-review")
  }
})
test("a review reply includes no free-form attempt metadata or raw findings", () => {
  const classified = classifyWorkflowEvent({ type: "late-review", actor: "beta", details: {
    verdict: "request-changes", summary: "<!channel> secret", head: "private" } })
  const line = renderReply(classified)
  assert.match(line, /beta/)
  assert.match(line, /request-changes/)
  assert.doesNotMatch(line, /secret|channel|private/)
})

import { readLaneStates } from "../src/brain_train/slack-readers.mjs"
import { boardLanes } from "../src/brain_train/slack/board.mjs"
import { appendWorkflowEvent, readProjectConfig } from "../src/brain_train/core.mjs"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import fs from "node:fs/promises"
import path from "node:path"
import os from "node:os"

test("an assigned same-lab reviewer is not a fallback", () => {
  const classify = reason => classifyWorkflowEvent({ type: "review-attempt", details: { tier: "same-lab", reason } }).kind
  assert.equal(classify("assigned"), "review-attempt")
  for (const reason of ["other-lab-unavailable", "no-other-lab-configured"]) assert.equal(classify(reason), "review-fallback")
})
test("delivery reads a real pickup for both the card and the board", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bt-slack-pickup-"))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const repo = path.join(root, "repo")
  const exec = promisify(execFile)
  const git = (...args) => exec("git", ["-C", repo, ...args])
  await exec("git", ["init", "-q", "-b", "main", repo])
  const run = (...args) => exec(process.execPath, [path.resolve("src/brain_train/cli.mjs"), ...args],
    { cwd: repo, env: { ...process.env, CI: "true", BRAIN_TRAIN_HOME: path.join(root, "home"), BTRAIN_AGENT: "alpha" } })
  await run("init", repo, "--tracked", "--agent", "alpha", "--agent", "beta", "--core-only", "--no-hooks")
  await git("add", ".")
  await git("-c", "user.name=fixture", "-c", "user.email=fixture@example.org", "-c", "commit.gpgsign=false", "commit", "-qm", "initial")
  await git("checkout", "-qb", "feature")
  await run("handoff", "claim", "--lane", "a", "--owner", "alpha", "--reviewer", "beta", "--files", "note.md", "--task", "document pickup")
  await run("handoff", "update", "--lane", "a", "--status", "needs-review", "--base", "main", "--no-dispatch", "--no-diff",
    "--preflight", "reviewed docs", "--changed", "note.md", "--verification", "manual", "--verification", "- [X] code-simplifier passed",
    "--gap", "none", "--why", "verify pickup", "--review-ask", "confirm status")
  const config = await readProjectConfig(repo)
  for (const type of ["review-attempt", "review-pickup"]) {
    await appendWorkflowEvent(repo, config, { type, actor: "beta", laneId: "a", details: { reviewer: "beta", attemptId: "r", tier: "other-lab" } })
  }
  const lane = (await readLaneStates(repo)).find(l => l.laneId === "a")
  assert.equal(lane.status, "needs-review")
  assert.equal(buildCardFields(lane).status, "in-review")
  assert.equal(boardLanes([lane])[0].status, "in-review")
})

test("review replies retain their meaning without an actor", () => {
  for (const [type, expected] of [["review-attempt", /assigned/], ["review-pickup", /picked up/],
    ["fix-applied", /applied/], ["fix-confirmed", /confirmed/], ["late-review", /late review/]]) {
    assert.match(renderReply(classifyWorkflowEvent({ type })), expected)
  }
})

test("published event table preserves first-match order", async () => {
  const plan = await fs.readFile(new URL("../specs/024-slack-lane-publisher-implementation-plan.md", import.meta.url), "utf8")
  const table = plan.split("### Event kinds")[1].split("Every row above")[0]
  const kinds = [...table.matchAll(/^\| `([a-z-]+)` \|/gm)].map(match => match[1])
  assert.deepEqual(kinds, KIND_TABLE.map(row => row.kind))
})
