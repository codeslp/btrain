import "./helpers/session-env.mjs"
import test from "node:test"
import { activeAttempt, foldReviewRecord, eventsSinceLastClaim } from "../src/brain_train/review/record.mjs"
import { loadRunner } from "./helpers/review-core.mjs"
import assert from "node:assert/strict"
import { lateDecision, guardLateReviews, acknowledge, lateWarnings, readCancellationSignal, lateRecoverySourceConsumed } from "../src/brain_train/review/late.mjs"
import { VERDICT_DONE_FILE_ENV } from "../src/brain_train/review/verdict-return.mjs"

const head = "a".repeat(40)
const round = { id: "a", nonce: "dispatch", updated: "alpha stamp" }
const source = { actor: "alpha", laneId: "a" }
const system = { by: "btrain-system", schema: 1 }
const events = [
  { type: "claim" },
  { ...source, type: "review-request", details: {
    ...system, requestId: "r", branch: "topic", head, owner: "alpha", laneId: "a", otherLab: ["beta"],
  } },
  { ...source, type: "review-attempt",
    after: { owner: "alpha", status: "needs-review", lastUpdated: round.updated, reviewer: "beta", reviewHead: head },
    details: { ...system, attemptId: "a", requestId: "r", reviewer: "beta", head, tier: "other-lab",
      opened: "dispatch", nonce: round.nonce } },
  { ...source, type: "review-attempt-ended", details: { by: system.by, attemptId: "a", outcome: "unresponsive" } },
]
const input = { events, actor: "beta", laneId: "a", round, verdict: "request-changes", head,
  lane: { status: "needs-review", reviewHead: head } }
const late = { type: "late-review", details: { attemptId: "a", verdict: input.verdict, head } }
test("only an unresponsive outside reviewer on this claim can recover at the request head", () => {
  assert.equal(lateDecision(input), "recover")
  assert.equal(lateDecision({ ...input, head: "b".repeat(40) }), "record")
  assert.equal(lateDecision({ ...input, lane: { status: "ready-for-pr" } }), "record")
  assert.equal(lateDecision({ ...input, actor: "alpha" }), null)
  assert.equal(lateDecision({ ...input, events: [...events, { type: "claim" }] }), null)
  assert.equal(lateDecision({ ...input, events: [...events, late] }), "duplicate")
})
test("a late verdict needs one original dispatch on the same claim, lane and request", () => {
  for (const index of [1, 2, 3]) {
    assert.throws(() => lateDecision({ ...input, events: [...events, events[index]] }), /dispatch/)
  }
  for (const invalid of [{ nonce: "" }, { opened: "pickup" }, { requestId: "other" }, { requestId: undefined }, { by: "alpha" }]) {
    const copy = structuredClone(events)
    Object.assign(copy[2].details, invalid)
    assert.throws(() => lateDecision({ ...input, events: copy }), /dispatch/)
  }
  assert.throws(() => lateDecision({ ...input, laneId: "b" }), /dispatch/)
  assert.equal(lateDecision({ ...input, lane: { ...input.lane, prNumber: "7" } }), "record")
  assert.equal(lateDecision({ ...input, lane: { ...input.lane, reviewHead: "b".repeat(40) } }), "record")
  assert.equal(lateDecision({ ...input, head: "" }), "record")
  const replacement = { ...events[2], details: { ...events[2].details, attemptId: "replacement" } }
  assert.equal(lateDecision({ ...input, events: [...events, replacement] }), "record")
  replacement.details.tier = "same-lab"
  assert.equal(lateDecision({ ...input, events: [...events, replacement] }), "recover")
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

async function lateRepo(t, { dispatch = false, prFlow = false, fallback = false, foreground = false } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "late-review-"))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const repo = path.join(root, "repo")
  await exec("git", ["init", "-q", "-b", "main", repo])
  const cli = (agent, ...args) => exec(process.execPath, [path.resolve("src/brain_train/cli.mjs"), ...args],
    { cwd: repo, env: { ...process.env, BRAIN_TRAIN_HOME: path.join(root, "home"), BTRAIN_AGENT: agent, CI: "true" } })
  await cli("alpha", "init", repo, "--tracked", "--agent", "alpha", "--agent", "beta", ...(fallback ? ["--agent", "gamma"] : []), "--core-only", "--no-hooks")
  const git = async (...args) => (await exec("git", ["-C", repo, "-c", "user.email=test@example.org",
    "-c", "user.name=fixture", "-c", "commit.gpgsign=false", ...args])).stdout.trim()
  if (dispatch) {
    const toml = path.join(repo, ".btrain", "project.toml")
    let text = await fs.readFile(toml, "utf8")
    if (prFlow) text = text.replace(/(\[pr_flow\][^[]*?enabled\s*=\s*)false/, "$1true")
    const extraRunner = fallback ? '"gamma" = "claude -p"\n' : ""
    const extraLab = fallback ? 'gamma = "anthropic"\n' : ""
    await fs.writeFile(toml, text.replace(/\[agents\.runners\][\s\S]*?\n\[reviews\]/,
      '[agents.runners]\n"alpha" = "notify"\n"beta" = "codex exec"\n' + extraRunner + '\n[reviews]') +
      '\n[agents.labs]\nalpha = "anthropic"\nbeta = "openai"\n' + extraLab + '[review]\nreviewer_order = ["beta"' + (fallback ? ', "gamma"' : "") + ']\n' + (foreground ? 'other_lab_window = "1ms"\n' : ''))
  }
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
  return { root, repo, config, git, cli }
}

test("CLI shows late changes, checks verified ownership and refuses mixed writes", async t => {
  const { repo, root, config, git, cli } = await lateRepo(t)
  await git("branch", "-m", "renamed")
  for (const event of events.slice(1)) await appendWorkflowEvent(repo, config, { ...event, actor: "alpha", laneId: "a" })
  const baseline = (await cli("alpha", "handoff", "--lane", "a")).stdout.match(/state hash: (\S+)/)[1]
  const poll = () => cli("alpha", "handoff", "--lane", "a", "--since", baseline)
  const submit = () => exec(process.execPath, [path.resolve("src/brain_train/cli.mjs"), "handoff", "request-changes", "--lane", "a", "--summary", "late finding"],
    { cwd: repo, env: { ...process.env, BRAIN_TRAIN_HOME: path.join(root, "home"), BTRAIN_AGENT: "beta",
      BTRAIN_PEER_REVIEW: "1", BTRAIN_PEER_REVIEW_ROUND: JSON.stringify(round) } })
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

for (const scenario of ["resolve", "PR approval", "request-changes", "missing reason"]) {
  test("late recovery through the normal writer for " + scenario, { timeout: 30000 }, async t => {
    const prFlow = scenario === "PR approval"
    const verdict = prFlow || scenario === "resolve" ? "resolve" : "request-changes"
    const { repo, core, laneId, options, lease, round, start } = await idleUnresponsiveOtherLab(t, { prFlow })
    const retry = { ...options, lock: await lease(), actor: "beta", verdict, round }
    process.env.BTRAIN_AGENT = "beta"
    process.env.BTRAIN_PEER_REVIEW = "1"
    process.env.BTRAIN_PEER_REVIEW_ROUND = JSON.stringify(round)
    const writer = verdict === "resolve" ? core.resolveHandoff : core.requestChangesHandoff
    const publish = () => writer(repo, {
      lane: laneId, actor: "beta", summary: "fixture verdict",
      ...(scenario === "request-changes" ? { "reason-code": "spec-mismatch" } : {}),
    })
    if (scenario === "missing reason") {
      await assert.rejects(core.withRecoveredReviewVerdict(retry, publish), /requires a reason code/)
      assert.equal((await options.readLane()).status, "needs-review")
      const failed = await options.readEvents()
      assert.equal(failed.some(e => e.type === verdict), false)
      assert.equal(activeAttempt(foldReviewRecord(failed)), null)
      const restored = failed.findLast(e => e.type === "review-attempt")
      assert.equal(restored.details.recoveredFrom, round.id)
      const ends = failed.filter(e => e.type === "review-attempt-ended" &&
        e.details.attemptId === restored.details.attemptId)
      assert.equal(ends.length, 1)
      assert.equal(ends[0].details.outcome, "failed")
      assert.equal(ends[0].details.requestId, start.details.requestId)
      assert.equal(ends[0].details.by, "btrain-system")
      assert.equal(failed.filter(e => e.type === "review-attempt" && e.details.recoveredFrom === round.id).length, 1)
      assert.equal((await core.withRecoveredReviewVerdict(retry, publish)).ok, false)
      assert.equal(activeAttempt(foldReviewRecord(await options.readEvents())), null)
      await retry.lock.release()
      process.env.BTRAIN_AGENT = "alpha"
      delete process.env.BTRAIN_PEER_REVIEW
      delete process.env.BTRAIN_PEER_REVIEW_ROUND
      const next = await lease()
      const result = await core.runCoordinatorReviewRound({ ...options, lock: next })
      assert.equal(result.outcome, "attempts-done")
      const retried = await options.readEvents()
      assert.equal(retried.filter(e => e.type === "review-attempt-ended" &&
        e.details.attemptId === restored.details.attemptId).length, 1)
      const redispatch = retried.findLast(e => e.type === "review-attempt")
      assert.equal(redispatch.details.recoveredFrom, undefined)
      assert.equal(redispatch.details.opened, "dispatch")
      assert.notEqual(redispatch.details.attemptId, restored.details.attemptId)
      assert.notEqual(redispatch.details.nonce, restored.details.nonce)
      assert.equal(retried.at(-1).details.outcome, "unresponsive")
      return
    }
    await assert.rejects(publish(), /attempt/i)
    assert.equal((await options.readLane()).status, "needs-review")
    const result = await core.withRecoveredReviewVerdict(retry, publish)
    assert.ok(result.ok)
    assert.notEqual(result.attemptId, round.id)
    const decisions = (await options.readEvents()).filter(e => e.type === verdict)
    assert.equal(decisions.length, 1)
    assert.equal(decisions[0].actor, "beta")
    assert.equal(decisions[0].details.attemptId, result.attemptId)
    assert.equal(decisions[0].details.requestId, start.details.requestId)
    const expected = prFlow ? "ready-for-pr" : verdict === "resolve" ? "resolved" : "changes-requested"
    assert.equal((await options.readLane()).status, expected)
    assert.ok(!activeAttempt(foldReviewRecord(await options.readEvents())))
    assert.equal((await core.withRecoveredReviewVerdict(retry, publish)).ok, false)
  })
}

async function idleUnresponsiveOtherLab(t, { prFlow = false, fallback = false, activeFallback = false, foreground = false } = {}) {
  const original = process.env
  process.env = { ...original }
  t.after(() => { process.env = original })
  delete process.env[VERDICT_DONE_FILE_ENV]
  const core = await loadRunner(t)
  const { repo, root, config, git } = await lateRepo(t, { dispatch: true, prFlow, fallback, foreground })
  const laneId = "a"
  const handoffPath = core.getLaneHandoffPath(repo, config, laneId)
  const file = core.requestLockPath(path.join(repo, ".btrain", "reviews"), laneId)
  const lease = async () => {
    const lock = await core.acquireRequestLock(file, { serialize: core.withFileLock, guardReviewGroup: true })
    assert.ok(lock.acquired)
    t.after(() => lock.release())
    return lock
  }
  const lock = await lease()
  let time = Date.now()
  const options = {
    repoRoot: repo, config, laneId, handoffPath, lock,
    readLane: () => core.readLaneState(repo, config, laneId),
    readEvents: () => core.readWorkflowEvents(repo, config, laneId),
    readPolicy: () => core.readProjectConfig(repo),
    underLock: fn => core.withFileLock(handoffPath + ".lock", fn),
    append: event => core.appendWorkflowEvent(repo, config, event),
    updateHandoff: core.updateHandoff, authorHistorySinceClaim: core.authorHistorySinceClaim,
    getConfiguredAgentNames: core.getConfiguredAgentNames, normalizeAgentName: core.normalizeAgentName,
    resolveWorker: (agent, policy) => core.resolveLoopRunner(agent, policy, repo, {
      prompt: "fixture", permissionPhase: "read", peerReview: true,
    }),
    now: () => time, sleep: async ms => { time += ms }, probe: async () => true,
    launch: async ({ signal }) => ({ exit: new Promise(resolve => {
      signal.addEventListener("abort", () => resolve({ exitCode: 1 }), { once: true })
    }) }),
  }
  process.env.BRAIN_TRAIN_HOME = path.join(root, "home")
  process.env.BTRAIN_AGENT = "alpha"
  assert.equal((await core.runCoordinatorReviewRound(options)).outcome, "attempts-done")
  const history = await options.readEvents()
  assert.equal(history.at(-1).details.outcome, "unresponsive")
  const start = history.findLast(e => e.type === "review-attempt")
  const round = { id: start.details.attemptId, nonce: start.details.nonce, updated: start.after.lastUpdated }
  const lane = await options.readLane()
  const reviewHead = lane.reviewHead
  assert.match(reviewHead, /^[a-f0-9]{40}$/)
  assert.equal(activeAttempt(foldReviewRecord(history)), null)
  await lock.release()
  if (fallback && !activeFallback) {
    await options.sleep(16 * 60_000)
    const replacement = await lease()
    const result = await core.runCoordinatorReviewRound({
      ...options, lock: replacement, launch: async () => ({ exit: Promise.resolve({ exitCode: 0 }) }),
    })
    await replacement.release()
    assert.equal(result.outcome, "same-lab-ended")
    assert.equal((await options.readLane()).reviewer, "gamma")
    assert.notEqual((await options.readLane()).lastUpdated, round.updated)
  }
  return { repo, root, core, git, options, lease, start, laneId, round, reviewHead, readEvents: options.readEvents, readLane: options.readLane }
}

function peerVerdictExec(root, repo, agent, round, argv, doneFile) {
  return exec(process.execPath, [path.resolve("src/brain_train/cli.mjs"), ...argv],
    { cwd: repo, timeout: 15000, env: {
      ...process.env, BRAIN_TRAIN_HOME: path.join(root, "home"), BTRAIN_AGENT: agent, CI: "true",
      BTRAIN_PEER_REVIEW: "1", BTRAIN_PEER_REVIEW_ROUND: JSON.stringify(round),
      ...(doneFile ? { [VERDICT_DONE_FILE_ENV]: doneFile } : {}),
    } })
}

async function doneFileExists(file) {
  try {
    await fs.access(file)
    return true
  } catch {
    return false
  }
}

for (const scenario of ["resolve", "PR approval", "request-changes", "resolve after ended fallback", "request-changes after ended fallback"]) {
  test("idle same-head unresponsive other-lab reviewer applies " + scenario + " through the real CLI (T029)",
    { timeout: 30_000 }, async t => {
      const prFlow = scenario === "PR approval"
      const verdict = scenario.startsWith("request-changes") ? "request-changes" : "resolve"
      const { repo, root, laneId, round, reviewHead, readEvents, readLane } =
        await idleUnresponsiveOtherLab(t, { prFlow, fallback: scenario.includes("ended fallback") })
      const doneFile = path.join(root, "verdict-done-" + verdict)
      const base = ["handoff", verdict, "--lane", laneId, "--reviewed-head", reviewHead, "--summary", "cli recovery verdict"]
      if (verdict === "request-changes") base.push("--reason-code", "spec-mismatch")
      const first = await peerVerdictExec(root, repo, "beta", round, base, doneFile)
      assert.match(first.stdout, verdict === "resolve" ? /Peer approval recorded/ : /Changes requested/)
      assert.equal(await doneFileExists(doneFile), true)
      const history = await readEvents()
      const restored = history.filter(e => e.type === "review-attempt" && e.details?.recoveredFrom === round.id)
      assert.equal(restored.length, 1)
      assert.equal(restored[0].details.boundVerdict, verdict)
      assert.ok(lateRecoverySourceConsumed(eventsSinceLastClaim(history), round.id))
      const decisions = history.filter(e => e.type === verdict)
      assert.equal(decisions.length, 1)
      assert.equal(decisions[0].actor, "beta")
      assert.equal(decisions[0].details.attemptId, restored[0].details.attemptId)
      const lane = await readLane()
      assert.equal(lane.status, prFlow ? "ready-for-pr" : verdict === "resolve" ? "resolved" : "changes-requested")
      assert.equal(activeAttempt(foldReviewRecord(history)), null)
      const replay = await peerVerdictExec(root, repo, "beta", round, base, path.join(root, "verdict-replay"))
      assert.match(replay.stdout, /Late verdict already recorded/)
      assert.equal(history.filter(e => e.type === verdict).length,
        (await readEvents()).filter(e => e.type === verdict).length)
      assert.equal(await doneFileExists(path.join(root, "verdict-replay")), false)
    })
}

test("real CLI late recovery enforces dispatched head and summary or reason before recovering (T029)",
  { timeout: 30_000 }, async t => {
    const { repo, root, laneId, round, reviewHead, readEvents } = await idleUnresponsiveOtherLab(t)
    const valid = ["handoff", "resolve", "--lane", laneId, "--reviewed-head", reviewHead, "--summary", "reviewed"]
    await assert.rejects(peerVerdictExec(root, repo, "beta", { ...round, nonce: "stale" }, valid), /original review dispatch/)
    await assert.rejects(peerVerdictExec(root, repo, "beta", round, [...valid, "--actor", "alpha"]), /does not match/)
    await assert.rejects(peerVerdictExec(root, repo, "beta", round, [...valid, "--override-id", "unused"]), /outside the scope/)
    const doneMissingHead = path.join(root, "done-missing-head")
    await assert.rejects(
      () => peerVerdictExec(root, repo, "beta", round,
        ["handoff", "resolve", "--lane", laneId, "--summary", "no head named"], doneMissingHead),
      err => err.code !== 0 && /reviewed-head|No verdict was recorded/.test(String(err.stdout) + err.stderr),
    )
    assert.equal(await doneFileExists(doneMissingHead), false)
    assert.equal((await readEvents()).filter(e => e.type === "review-attempt" && e.details?.recoveredFrom).length, 0)

    const doneMissingSummary = path.join(root, "done-missing-summary")
    await assert.rejects(
      () => peerVerdictExec(root, repo, "beta", round,
        ["handoff", "request-changes", "--lane", laneId, "--reviewed-head", reviewHead, "--reason-code", "spec-mismatch"],
        doneMissingSummary),
      err => err.code !== 0 && /summary|No verdict was recorded/.test(String(err.stdout) + err.stderr),
    )
    assert.equal(await doneFileExists(doneMissingSummary), false)

    await assert.rejects(
      peerVerdictExec(root, repo, "beta", round,
        ["handoff", "request-changes", "--lane", laneId, "--reviewed-head", reviewHead, "--summary", "missing reason"]),
      /requires a reason code/,
    )
    assert.equal((await readEvents()).some(e => e.details?.recoveredFrom), false)

    const doneWrongHead = path.join(root, "done-wrong-head")
    await assert.rejects(
      () => peerVerdictExec(root, repo, "beta", round,
        ["handoff", "resolve", "--lane", laneId, "--reviewed-head", "b".repeat(40),
          "--summary", "wrong head"], doneWrongHead),
      err => err.code !== 0,
    )
    assert.equal(await doneFileExists(doneWrongHead), false)
    assert.equal((await readEvents()).some(e => e.type === "late-review"), false)
  })

test("an idle late verdict cannot take a live lease or approve a moved branch", async t => {
  const { repo, root, git, lease, laneId, round, reviewHead, readEvents, readLane } = await idleUnresponsiveOtherLab(t)
  const done = path.join(root, "done")
  const submit = () => peerVerdictExec(root, repo, "beta", round,
    ["handoff", "resolve", "--lane", laneId, "--reviewed-head", reviewHead, "--summary", "late approval"], done)
  const lock = await lease()
  await assert.rejects(submit())
  assert.ok(await lock.stillHeld())
  assert.equal((await readEvents()).some(e => e.type === "late-review" || e.details?.recoveredFrom), false)
  await lock.release()
  await git("commit", "--allow-empty", "-qm", "advance")
  assert.match((await submit()).stdout, /Late verdict recorded/)
  assert.equal((await readLane()).status, "needs-review")
  assert.equal((await readEvents()).some(e => e.type === "resolve" || e.details?.recoveredFrom), false)
  assert.equal(await doneFileExists(done), false)
})

for (const [verdict, exitsEarly] of [["resolve", false], ["request-changes", false], ["resolve", true]]) {
  const race = exitsEarly ? " after exit before poll" : ""
  test("active fallback stops before late CLI " + verdict + race, { timeout: 30000 }, async t => {
    const { repo, root, core, options, lease, laneId, round, reviewHead, readEvents } =
      await idleUnresponsiveOtherLab(t, { fallback: true, activeFallback: true })
    await options.sleep(16 * 60_000)
    const lock = await lease()
    const done = path.join(root, "late-done")
    const args = ["handoff", verdict, "--lane", laneId, "--reviewed-head", reviewHead, "--summary", "late review"]
    if (verdict === "request-changes") args.push("--reason-code", "spec-mismatch")
    let submission, staged, aborted = false
    const result = await core.runCoordinatorReviewRound({
      ...options, lock, readCancellationSignal,
      launch: async ({ signal, attemptId, reviewer }) => {
        assert.equal(reviewer, "gamma")
        await assert.rejects(peerVerdictExec(root, repo, "beta", { ...round, nonce: "bad" }, args))
        await assert.rejects(peerVerdictExec(root, repo, "beta", round, args.slice(0, 6)), /summary/)
        assert.equal(readCancellationSignal(await readEvents()), null)
        submission = peerVerdictExec(root, repo, "beta", round, args, done).catch(error => error)
        for (let i = 0; i < 150; i++) {
          const response = await Promise.race([submission, new Promise(resolve => setTimeout(resolve, 25))])
          staged = readCancellationSignal(await readEvents())
          if (response || staged) break
        }
        assert.equal(await doneFileExists(done), false)
        if (!staged) return { exit: Promise.resolve({ exitCode: 1 }) }
        assert.equal(staged.replacementAttemptId, attemptId)
        if (exitsEarly) return { exit: Promise.resolve({ exitCode: 0 }) }
        return { exit: new Promise(resolve => signal.addEventListener("abort", () => {
          aborted = true
          resolve({ exitCode: 1 })
        }, { once: true })) }
      },
    }).finally(() => lock.release())
    const response = await submission
    assert.ok(staged, response?.stderr || "no cancellation staged")
    assert.equal(result.outcome, "same-lab-ended")
    assert.equal(aborted, !exitsEarly)
    assert.equal(await doneFileExists(done), true, response?.stderr)
    const history = await readEvents()
    const stop = history.findIndex(e => e.type === "review-attempt-ended" &&
      e.details.attemptId === staged.replacementAttemptId && e.details.outcome === "superseded" &&
      e.details.detail === "other-lab-recovered")
    const restore = history.findIndex(e => e.type === "review-attempt" && e.details.recoveredFrom === round.id)
    assert.ok(stop >= 0 && restore > stop)
    const decisions = history.filter(e => e.type === verdict)
    assert.equal(decisions.length, 1)
    assert.equal(decisions[0].details.attemptId, history[restore].details.attemptId)
    const replay = await peerVerdictExec(root, repo, "beta", round, args)
    assert.match(replay.stdout, /already recorded/)
    assert.equal((await readEvents()).filter(e => e.type === verdict).length, 1)
  })
}

test("foreground fallback exits before the original reviewer can resolve", {
  skip: process.platform === "win32", timeout: 45000,
}, async t => {
  const { repo, root, laneId, round, reviewHead, readEvents, readLane } =
    await idleUnresponsiveOtherLab(t, { fallback: true, activeFallback: true, foreground: true })
  const marker = path.join(root, "started")
  for (const tool of ["claude", "codex"]) {
    await fs.writeFile(path.join(root, tool), `#!${process.execPath}
if (process.argv.includes("--version")) { console.log("${tool} 1.0"); process.exit(0) }
require("node:fs").writeFileSync(${JSON.stringify(marker)}, "${tool}:" + process.pid)
setTimeout(() => process.exit(1), 12000)
`, { mode: 0o755 })
  }
  const loop = exec(process.execPath, [path.resolve("src/brain_train/cli.mjs"), "loop",
    "--lane", laneId, "--max-rounds", "2", "--timeout", "20", "--poll-interval", "0.05"],
    { cwd: repo, timeout: 25000, env: { ...process.env, CI: "true", PATH: root + path.delimiter + process.env.PATH } })
    .catch(error => error)
  try {
    for (let i = 0; i < 200 && !await doneFileExists(marker); i++) {
      if (await Promise.race([loop, new Promise(resolve => setTimeout(resolve, 40))])) break
    }
    if (!await doneFileExists(marker)) {
      const result = await loop
      assert.fail(result.stdout + result.stderr)
    }
    const [tool, pid] = (await fs.readFile(marker, "utf8")).split(":")
    assert.equal(tool, "claude")
    const done = path.join(root, "verdict-done")
    await peerVerdictExec(root, repo, "beta", round,
      ["handoff", "resolve", "--lane", laneId, "--reviewed-head", reviewHead, "--summary", "late approval"], done)
    assert.throws(() => process.kill(Number(pid), 0), { code: "ESRCH" })
    assert.equal(await doneFileExists(done), true)
    const result = await loop
    assert.ok(!(result instanceof Error), result.stdout + result.stderr)
    assert.equal((await readLane()).status, "resolved")
    const history = await readEvents()
    assert.equal(history.filter(e => e.type === "review-attempt").length, 3)
    assert.equal(history.filter(e => e.type === "resolve").length, 1)
    assert.equal(history.filter(e => e.details?.detail === "other-lab-recovered").length, 1)
  } finally {
    await loop
  }
})
