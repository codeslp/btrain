import test from "node:test"
import assert from "node:assert/strict"
import { lateDecision, guardLateReviews, acknowledge, lateWarnings } from "../src/brain_train/review/late.mjs"

const head = "a".repeat(40)
const events = [
  { type: "claim" },
  { type: "review-request", details: { requestId: "r", branch: "topic", head } },
  { type: "review-attempt", details: { attemptId: "a", requestId: "r", reviewer: "beta", head, tier: "other-lab" } },
  { type: "review-attempt-ended", details: { attemptId: "a", outcome: "unresponsive" } },
]
const input = { events, actor: "beta", attemptId: "a", verdict: "request-changes", head, lane: { status: "needs-review" } }
const late = { type: "late-review", details: { attemptId: "a", verdict: input.verdict, head } }
test("only an unresponsive outside reviewer on this claim can recover at the request head", () => {
  assert.equal(lateDecision(input), "recover")
  assert.equal(lateDecision({ ...input, head: "b".repeat(40) }), "record")
  assert.equal(lateDecision({ ...input, lane: { status: "ready-for-pr" } }), "record")
  assert.equal(lateDecision({ ...input, actor: "alpha" }), null)
  assert.equal(lateDecision({ ...input, events: [...events, { type: "claim" }] }), null)
  assert.equal(lateDecision({ ...input, events: [...events, late] }), "duplicate")
})
test("late change requests block only creation and only until acknowledged", () => {
  const history = [...events, late]
  assert.throws(() => guardLateReviews(history, {}, "a"), /ack-late-review/)
  assert.doesNotThrow(() => guardLateReviews(history, { prNumber: "15" }, "a"))
  assert.doesNotThrow(() => guardLateReviews([...events, { ...late, details: { verdict: "resolve" } }], {}, "a"))
  assert.equal(lateWarnings(history, "a").length, 1)
  const detail = { ...late, details: { ...late.details, summary: "fix rollback\n\x1b[31m" + "a".repeat(900) } }
  const [line] = lateWarnings([detail], "a")
  assert.match(line, /fix rollback/)
  assert.doesNotMatch(line, /[\r\n\x1b]/)
  assert.ok(line.length < 750)
  assert.throws(() => guardLateReviews([detail], {}, "a"), /fix rollback/)
  assert.throws(() => acknowledge(history, "beta", "alpha"), /owner/)
  assert.throws(() => acknowledge(history, "", ""), /owner/)
  history.push(acknowledge(history, "alpha", "alpha"))
  assert.deepEqual(lateWarnings(history, "a"), [])
  assert.equal(acknowledge(history, "alpha", "alpha"), null)
  guardLateReviews(history, {}, "a")
  assert.throws(() => guardLateReviews([...history, late], {}, "a"), /ack-late-review/)
})

import { execFile } from "node:child_process"
import { promisify } from "node:util"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { appendWorkflowEvent, readProjectConfig, readWorkflowEvents } from "../src/brain_train/core.mjs"
const exec = promisify(execFile)

test("CLI shows late changes, checks verified ownership and refuses mixed writes", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "late-review-"))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const repo = path.join(root, "repo")
  await exec("git", ["init", "-q", "-b", "main", repo])
  const cli = (agent, ...args) => exec(process.execPath, [path.resolve("src/brain_train/cli.mjs"), ...args],
    { cwd: repo, env: { ...process.env, BRAIN_TRAIN_HOME: path.join(root, "home"), BTRAIN_AGENT: agent, CI: "true" } })
  await cli("alpha", "init", repo, "--tracked", "--agent", "alpha", "--agent", "beta", "--core-only", "--no-hooks")
  const git = async (...args) => (await exec("git", ["-C", repo, "-c", "user.email=test@example.org",
    "-c", "user.name=fixture", "-c", "commit.gpgsign=false", ...args])).stdout.trim()
  await git("commit", "--allow-empty", "-qm", "base")
  await git("checkout", "-qb", "topic")
  await cli("alpha", "handoff", "claim", "--lane", "a", "--task", "work", "--owner", "alpha", "--reviewer", "beta", "--files", "src/")
  await fs.mkdir(path.join(repo, "src"), { recursive: true })
  await fs.writeFile(path.join(repo, "src", "file"), "change")
  await git("add", "src/file")
  await git("commit", "-qm", "change")
  await cli("alpha", "handoff", "update", "--lane", "a", "--status", "needs-review", "--actor", "alpha",
    "--base", "main", "--no-dispatch", "--preflight", "read files", "--changed", "src/file",
    "--verification", "node --test", "--verification", "- [X] code-simplifier passed",
    "--gap", "none", "--why", "exercise late verdict", "--review-ask", "check it")
  const config = await readProjectConfig(repo)
  await git("branch", "-m", "renamed")
  for (const event of events.slice(1)) await appendWorkflowEvent(repo, config, { ...event, actor: "alpha", laneId: "a" })
  const baseline = (await cli("alpha", "handoff", "--lane", "a")).stdout.match(/state hash: (\S+)/)[1]
  const poll = () => cli("alpha", "handoff", "--lane", "a", "--since", baseline)
  const submit = () => exec(process.execPath, [path.resolve("src/brain_train/cli.mjs"), "handoff", "request-changes", "--lane", "a", "--summary", "late finding"],
    { cwd: repo, env: { ...process.env, BRAIN_TRAIN_HOME: path.join(root, "home"), BTRAIN_AGENT: "beta",
      BTRAIN_PEER_REVIEW: "1", BTRAIN_PEER_REVIEW_ROUND: JSON.stringify({ id: "a" }) } })
  assert.match((await submit()).stdout, /Late verdict recorded/)
  assert.match((await submit()).stdout, /already recorded/)
  assert.equal((await readWorkflowEvents(repo, config, "a")).filter(e => e.type === "late-review").length, 1)
  assert.match((await poll()).stdout, /unchanged[\s\S]*late finding.*ack-late-review/)
  const waited = await cli("alpha", "handoff", "wait", "--lane", "a", "--since", baseline, "--timeout", "0.1").catch(e => e)
  assert.equal(waited.code, 2)
  assert.match(waited.stdout, /late finding/)
  const args = ["handoff", "update", "--lane", "a", "--ack-late-review"]
  assert.match((await cli("alpha", "handoff", "--lane", "a")).stdout, /unacknowledged late review.*late finding/)
  assert.match((await cli("alpha", "doctor", "--repo", repo, "--skip-feedback").catch(e => e)).stdout, /unacknowledged late review.*late finding/)
  await assert.rejects(cli("beta", ...args), /verified lane owner/)
  await assert.rejects(cli("alpha", ...args, "--task", "other"), /alone/)
  await Promise.all([cli("alpha", ...args), cli("alpha", ...args)])
  const history = await readWorkflowEvents(repo, config, "a")
  assert.equal(history.filter(e => e.type === "late-review-ack").length, 1)
  assert.deepEqual(lateWarnings(history, "a"), [])
  assert.doesNotMatch((await poll()).stdout, /late finding/)
})
