import "./helpers/session-env.mjs"
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { patchHandoff, checkHandoff, getRepoPaths, listActiveOverrides, readProjectConfig } from "../src/brain_train/core.mjs"
import {
  activateLocalReviewFallback,
  buildReviewerDispatchPrompt,
  buildReviewerUnavailableEvidence,
  currentClaimOutageEvidence,
  detectPrOpenedBeforeReview,
  driveReviewerOutage,
  enforceLocalReview,
  evaluateLocalReviewFallback,
  assignBackupReviewer,
  EVIDENCE_SOURCE_RUNNER_EXIT,
  FALLBACK_REFUSALS,
  EXCERPT_MAX_CHARS,
  FALLBACK_WINDOW_DEFAULT_MS,
  getLocalReviewFallbackWindowMs,
  LOCAL_REVIEW_FALLBACK_REVOKED_EVENT,
  localReviewFallbackState,
  PR_OPENED_BEFORE_REVIEW,
  readLaneEvents,
  recordPrOpenedBeforeReview,
  recordReviewerUnavailable,
  resolveFallbackReviewerChain,
  REVIEWER_DISPATCH_POLICY_LINES,
} from "../src/brain_train/local_review.mjs"
import {
  classifyProviderQuota,
  PROVIDER_QUOTA_CHANNELS,
  providerQuotaSignatures,
} from "../src/brain_train/review/runner-table.mjs"
import { listOpenPrsForBranch, runPrCreate, runPrPoll, runPrRequestReview } from "../src/brain_train/pr-flow.mjs"

const SAMPLES = path.resolve("test/fixtures/runner-signals")
const sample = (name) => fs.readFile(path.join(SAMPLES, name), "utf8")

const exec = promisify(execFile)
const CLI_PATH = path.resolve("src/brain_train/cli.mjs")

function cliEnv(home, agent) {
  const env = { ...process.env }
  for (const key of ["BTRAIN_AGENT", "BRAIN_TRAIN_AGENT", "BTRAIN_LANE", "BTRAIN_LANE_LOCKED", "BTRAIN_REPO", "BTRAIN_LOOP_ACTIVE"]) {
    delete env[key]
  }
  return { ...env, BRAIN_TRAIN_HOME: home, BTRAIN_NO_REVIEW_DISPATCH: "1", CI: "true", BTRAIN_AGENT: agent }
}

async function btrain(args, { cwd, home, agent = "alpha", env = {} }) {
  try {
    const result = await exec("node", [CLI_PATH, ...args], { cwd, env: { ...cliEnv(home, agent), ...env }, maxBuffer: 5 * 1024 * 1024 })
    return { stdout: result.stdout.trim(), stderr: result.stderr.trim(), code: 0 }
  } catch (error) {
    return { stdout: error.stdout?.trim() || "", stderr: error.stderr?.trim() || "", code: typeof error.code === "number" ? error.code : 1 }
  }
}

async function git(cwd, ...args) {
  const { stdout } = await exec("git", ["-C", cwd, ...args])
  return stdout.trim()
}

const REVIEW_CONTEXT = [
  "--preflight", "read the lane files",
  "--changed", "src/a/feature.mjs - the change",
  "--verification", "node --test",
  "--verification", "- [X] code-simplifier passed",
  "--gap", "none",
  "--why", "exercise local peer review",
  "--review-ask", "check the gate",
]

async function commit(repo, text) {
  await fs.writeFile(path.join(repo, "src", "a", "feature.mjs"), text)
  await git(repo, "add", "-A")
  await git(repo, "commit", "-q", "-m", `change: ${text.length}`)
  return git(repo, "rev-parse", "HEAD")
}

// A PR-flow repo with lane a claimed by alpha and reviewed by beta, and a
// real bare `origin` carrying `main`. The gate reads the base off the remote
// on every path, so a repo without one cannot exercise it.
async function withRepo(fn, { single = false, third = false, custom = false, local = false } = {}) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "btrain-local-review-")))
  const home = path.join(root, "home")
  const repo = path.join(root, "repo")
  const bare = path.join(root, "remote.git")
  try {
    await exec("git", ["init", "-q", "-b", "main", repo])
    await git(repo, "config", "user.email", "test@example.com")
    await git(repo, "config", "user.name", "Test Bot")
    await git(repo, "config", "commit.gpgsign", "false")
    await fs.mkdir(path.join(repo, "src", "a"), { recursive: true })
    const init = await btrain(["init", repo, ...(local ? [] : ["--tracked"]), "--agent", "alpha", "--agent", "beta", ...(third ? ["--agent", "gamma"] : []), "--core-only", "--no-hooks"], { cwd: repo, home })
    assert.equal(init.code, 0, init.stderr)
    await fs.appendFile(path.join(repo, ".btrain", "project.toml"), '\n[pr_flow]\nenabled = true\nbase = "main"\n')
    if (single) {
      const configPath = path.join(repo, ".btrain", "project.toml")
      await fs.writeFile(configPath, (await fs.readFile(configPath, "utf8")).replace("[lanes]\nenabled = true", "[lanes]\nenabled = false"))
      if (custom) {
        const text = await fs.readFile(configPath, "utf8")
        await fs.writeFile(configPath, 'handoff_path = ".btrain/custom-review.md"\n' + text.replace(/^handoff_path = .*$/m, ""))
      }
    }
    await commit(repo, "export const feature = 0\n")
    await exec("git", ["init", "-q", "--bare", "-b", "main", bare])
    await git(repo, "remote", "add", "origin", bare)
    await git(repo, "push", "-q", "origin", "main")
    // The lane works on a branch so `--base main` sees a real diff, which is
    // what the needs-review evidence gate requires.
    await git(repo, "checkout", "-q", "-b", "feat/gate")

    const claim = await btrain(["handoff", "claim", ...(single ? [] : ["--lane", "a"]), "--task", "gate lane", "--owner", "alpha", "--reviewer", "beta", "--files", "src/a/"], { cwd: repo, home })
    assert.equal(claim.code, 0, `${claim.stdout}\n${claim.stderr}`)
    const headA = await commit(repo, "export const feature = 1\n")

    await fn({ repo, home, headA, bare, baseSha: await git(bare, "rev-parse", "refs/heads/main") })
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
}

// What the gate should compute for a bare remote: `path:<dir>` without the
// `.git`, the base ref, and the object that ref is at on the remote itself.
async function handOff(repo, home) {
  const review = await btrain(
    ["handoff", "update", "--lane", "a", "--status", "needs-review", "--actor", "alpha", "--base", "main", "--no-dispatch", ...REVIEW_CONTEXT],
    { cwd: repo, home },
  )
  assert.equal(review.code, 0, `${review.stdout}\n${review.stderr}`)
}

async function laneA(repo) {
  const handoff = await checkHandoff(repo)
  return handoff.lanes ? handoff.lanes.find((lane) => lane._laneId === "a") : handoff.current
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

// A PR-flow snapshot with no reviewer verdict and no designated transition
// behind it: the state a btrain older than the gates could leave in a handoff
// file. The CLI now refuses to produce it — spec 023 WS3 retired the L4 target
// slice, and the link gate refuses an unapproved PR — so it is written straight
// into the file. What these fixtures cover is how the override fold and the bot
// gates read such a lane, not how it came to exist.
async function seedLaneSnapshot(repo, { lane = "a", status = "", prNumber = "", single = false } = {}) {
  const file = path.join(repo, ".claude", "collab", `HANDOFF_${lane.toUpperCase()}.md`)
  const content = await fs.readFile(file, "utf8")
  const start = content.indexOf("## Current")
  assert.ok(start >= 0, "the handoff file has a Current section")
  let current = content.slice(start)
  assert.match(current, /^Last Updated: /m)
  const before = current.match(/^Status: (.*)$/m)?.[1].trim() || ""
  if (status) current = current.replace(/^Status: .*$/m, `Status: ${status}`)
  if (prNumber) {
    current = /^PR: /m.test(current)
      ? current.replace(/^PR: .*$/m, `PR: ${prNumber}`)
      : current.replace(/^Last Updated: /m, `PR: ${prNumber}\nLast Updated: `)
  }
  await fs.writeFile(file, content.slice(0, start) + current)
  // The old write left a status event behind as well, and the override fold
  // reads the event log, so the fixture leaves the same pair of records.
  if (status && status !== before) {
    // A single-handoff repository keeps its events in `repo.jsonl`, which is
    // the log the repo-scoped fold reads.
    await fs.appendFile(path.join(getRepoPaths(repo).eventsDir, single ? "repo.jsonl" : `lane-${lane}.jsonl`), JSON.stringify({
      type: "update",
      laneId: single ? "" : lane,
      actor: "alpha",
      at: new Date().toISOString(),
      before: { status: before },
      after: { status },
      details: { transitionEvent: "handoff update --status", "transition-advisory": "L4" },
    }) + "\n")
  }
}

const readyWithoutApproval = (repo) => seedLaneSnapshot(repo, { status: "ready-for-pr" })

async function finishPeerReview(repo, home) {
  const pickup = await btrain(["handoff", "--lane", "a"], { cwd: repo, home, agent: "beta" })
  assert.equal(pickup.code, 0, pickup.stderr)
  const result = await btrain(["handoff", "resolve", "--lane", "a", "--summary", "Peer checks passed"], { cwd: repo, home, agent: "beta" })
  assert.equal(result.code, 0, result.stderr)
}


// The real route: `--pr` on a lane whose peer already approved it.
async function linkApprovedPr(repo, home) {
  const result = await btrain(["handoff", "update", "--lane", "a", "--status", "pr-review", "--pr", "7"], { cwd: repo, home })
  assert.equal(result.code, 0, result.stderr)
}

const linkPr = (repo) => seedLaneSnapshot(repo, { status: "pr-review", prNumber: "7" })

async function withGitHub(repo, headA, baseSha, fn) {
  const root = path.dirname(repo)
  const bin = path.join(root, "bin")
  const posted = path.join(root, "posted")
  const reviews = path.join(root, "reviews.json")
  const pullFile = path.join(root, "pull.json")
  const listFile = path.join(root, "pr-list.json")
  await fs.writeFile(listFile, "[]")
  const pull = JSON.stringify({
    number: 7, url: "https://github.com/o/r/pull/7", headRefName: "feat/gate",
    headRefOid: headA, baseRefName: "main", baseRefOid: baseSha,
  })
  await fs.writeFile(pullFile, pull)
  await fs.mkdir(bin)
  await fs.writeFile(reviews, "[]")
  await fs.writeFile(path.join(bin, "gh"), `#!/bin/sh
case "$1 $2" in
  "--version ") echo "gh version 2";;
  "pr view") cat ${JSON.stringify(pullFile)};;
  "pr list") printf '%s\\n' "$*" >> ${JSON.stringify(path.join(root, "pr-list-args"))}; cat ${JSON.stringify(listFile)};;
  "pr create") echo "https://github.com/o/r/pull/7";;
  "pr comment") printf '%s\\n' "$*" >> ${JSON.stringify(posted)};;
  "api repos/o/r/pulls/7/reviews") cat ${JSON.stringify(reviews)};;
  "api "*) echo "[]";;
  *) exit 1;;
esac
`, { mode: 0o755 })

  // A bot review is submitted for one commit. `commit` names which, so a test
  // can show that a review of an older head is not a review of this one.
  const setReview = (state, commit = headA) => fs.writeFile(reviews, JSON.stringify(
    ["chatgpt-codex-connector[bot]", "unblocked[bot]"].map((login, index) => ({
      id: index + 1, state, commit_id: commit, user: { login }, submitted_at: "2026-11-20T09:00:00Z",
    })),
  ))
  return withPath(bin, () => fn({
    setReview,
    setState: (state) => fs.writeFile(pullFile, JSON.stringify({ ...JSON.parse(pull), state })),
    // The PR's head moves when the owner pushes again. The recorded bot
    // reviews stay on the commit they were submitted for.
    setHead: (sha) => fs.writeFile(pullFile, JSON.stringify({ ...JSON.parse(pull), headRefOid: sha })),
    posts: () => fs.readFile(posted, "utf8").catch(() => ""),
    // The PRs `gh pr list --state open --head <branch>` reports.
    setOpenPrs: (prs) => fs.writeFile(listFile, JSON.stringify(prs)),
    prListArgs: () => fs.readFile(path.join(root, "pr-list-args"), "utf8").catch(() => ""),
  }))
}

const request = (repo) => runPrRequestReview(repo, { lane: "a", actor: "alpha", bots: "all" })
const poll = (repo, options) => runPrPoll(repo, { lane: "a", actor: "alpha", ...options })
const noPeerReview = /needs a current local peer review/

describe("local peer-review workflow", () => {
  for (const mode of ["owner", "reviewer", "active", "unchanged", "unmarked", "stale", "mixed"]) {
    it("checks idle review repin for " + mode, async () => {
      await withRepo(async ({ repo, home, headA }) => {
        await handOff(repo, home)
        const peer = { cwd: repo, home, agent: "beta" }
        const pickup = () => btrain(["handoff", "--lane", "a"], peer)
        if (mode === "active") assert.equal((await pickup()).code, 0)
        if (mode === "mixed") {
          await commit(repo, "export const feature = 3\n")
          await git(repo, "commit", "--amend", "-qm", "review fix\n\nBtrain-Agent: beta")
        }
        if (mode !== "unchanged") {
          await commit(repo, "export const feature = 2\n")
          if (mode !== "unmarked") {
            const agent = mode === "reviewer" ? "beta" : "alpha"
            await git(repo, "commit", "--amend", "-qm", "advance\n\nBtrain-Agent: " + agent)
          }
        }
        const head = await git(repo, "rev-parse", "HEAD")
        if (mode === "stale") await commit(repo, "export const feature = 4\n")
        const update = await btrain(["handoff", "update", "--lane", "a", "--status", "needs-review",
          "--head", head, "--actor", "alpha", "--base", "main", "--no-dispatch", ...REVIEW_CONTEXT], { cwd: repo, home })
        if (mode === "owner" || mode === "unchanged") {
          assert.equal(update.code, 0, update.stderr)
        } else {
          assert.notEqual(update.code, 0)
          assert.match(update.stderr, /cannot replace the review request/i)
          assert.equal((await laneA(repo)).reviewHead, headA)
        }
        const events = await readLaneEvents(repo, "a")
        const requests = events.filter(e => e.type === "review-request")
        assert.equal(requests.length, mode === "owner" ? 2 : 1)
        assert.equal(requests[0].details.head, headA)
        if (mode === "active") assert.equal(events.filter(e => e.type === "review-attempt").length, 1)
        if (mode !== "owner") return
        const fresh = requests[1].details
        assert.equal(fresh.head, head)
        assert.notEqual(fresh.requestId, requests[0].details.requestId)
        assert.equal(fresh.requestedAt, events.findLast(e => e.type === "update").recordedAt)
        assert.equal((await pickup()).code, 0)
        const attempt = (await readLaneEvents(repo, "a")).findLast(e => e.type === "review-attempt")
        assert.equal(attempt.details.requestId, fresh.requestId)
        const verdict = await btrain(["handoff", "resolve", "--lane", "a", "--summary", "checked new head"], peer)
        assert.equal(verdict.code, 0, verdict.stderr)
      })
    })
  }

  it("retries a stale idle review repin in a single-handoff repository", async () => {
    await withRepo(async ({ repo, home, headA }) => {
      const submit = (...args) => btrain(["handoff", "update", "--status", "needs-review",
        "--base", "main", "--no-dispatch", ...REVIEW_CONTEXT, ...args], { cwd: repo, home })
      assert.equal((await submit()).code, 0)
      const advance = async n => {
        await commit(repo, "export const feature = " + n + "\n")
        await git(repo, "commit", "--amend", "-qm", "advance\n\nBtrain-Agent: alpha")
        return git(repo, "rev-parse", "HEAD")
      }
      const stale = await advance(2)
      const tip = await advance(3)
      assert.notEqual((await submit("--head", stale)).code, 0)
      assert.equal((await laneA(repo)).reviewHead, headA)
      const retry = await submit("--head", tip)
      assert.equal(retry.code, 0, retry.stderr)
      const next = await advance(4)
      const repeat = await submit("--head", next)
      assert.equal(repeat.code, 0, repeat.stderr)
      const requests = (await readLaneEvents(repo)).filter(e => e.type === "review-request")
      assert.deepEqual(requests.map(e => e.details.head), [headA, tip, next])
    }, { single: true })
  })

  it("creates a PR after the assigned peer approves with a plain summary", async () => {
    await withRepo(async ({ repo, home, headA, baseSha }) => {
      await handOff(repo, home)
      await finishPeerReview(repo, home)
      await withGitHub(repo, headA, baseSha, async ({ posts }) => {
        const result = await runPrCreate(repo, { lane: "a", actor: "alpha", bots: "all" })
        assert.equal(result.number, "7")
        assert.match(await posts(), /@codex review/)
      })
    })
  })

  for (const stage of ["create", "request", "clearance"]) {
    it(`refuses ${stage} when peer approval covers a different head`, async () => {
      await withRepo(async ({ repo, home, headA, baseSha, bare }) => {
        await handOff(repo, home)
        await finishPeerReview(repo, home)
        const headB = await commit(repo, "export const feature = 2\n")
        if (stage !== "create") {
          await git(repo, "remote", "add", "upstream", "https://github.com/o/r.git")
          await linkPr(repo)
        }
        await withGitHub(repo, headB, baseSha, async ({ posts, setReview }) => {
          await setReview("APPROVED")
          const act = () => {
            if (stage === "create") return runPrCreate(repo, { lane: "a", actor: "alpha", bots: "all" })
            if (stage === "request") return request(repo)
            return poll(repo, { apply: true })
          }
          await assert.rejects(act, (error) => {
            assert.ok(error.message.includes(headA), error.message)
            assert.ok(error.message.includes(headB), error.message)
            assert.match(error.message, /hand.*back for review/i)
            return true
          })
          assert.equal(await posts(), "")
          assert.equal((await laneA(repo)).status, stage === "create" ? "ready-for-pr" : "pr-review")
          if (stage === "create") await assert.rejects(git(bare, "show-ref", "--verify", "refs/heads/feat/gate"))
        })
      })
    })
  }

  for (const reviewHead of ["", undefined]) {
    it(`refuses peer approval with ${reviewHead === "" ? "empty" : "missing"} reviewHead`, async () => {
      await withRepo(async ({ repo, home, headA }) => {
        await handOff(repo, home)
        await finishPeerReview(repo, home)
        await assert.rejects(enforceLocalReview(repo, await readProjectConfig(repo), {
          lane: { ...await laneA(repo), reviewHead }, laneId: "a", stage: "Creating a PR", headSha: headA,
        }), /hand.*back for review/i)
      })
    })
  }

  it("lets a pending override authorize a head after the peer-approved one", async () => {
    await withRepo(async ({ repo, home, headA }) => {
      await handOff(repo, home)
      await finishPeerReview(repo, home)
      const headB = await commit(repo, "export const feature = 2\n")
      const enforce = async (stage) => enforceLocalReview(repo, await readProjectConfig(repo), {
        lane: await laneA(repo), laneId: "a", stage, headSha: headB,
      })
      // Without a grant, the new head still needs another peer review.
      await assert.rejects(enforce("Creating a PR"), (error) => {
        assert.ok(error.message.includes(headA) && error.message.includes(headB), error.message)
        return true
      })
      await grantLocalReview(repo, home)
      assert.equal((await laneA(repo)).reviewHead, headA)
      for (const stage of ["Creating a PR", "Requesting bot review", "Applying bot clearance"]) await enforce(stage)
      assert.equal((await listActiveOverrides(repo)).length, 0)
      const consumed = (await readLaneEvents(repo, "a")).filter((event) => event.type === "override-consumed")
      assert.equal(consumed.length, 1)
    })
  })

  for (const reviewHead of ["", undefined, "bad-head", "a".repeat(39), "a".repeat(41), "a".repeat(65), "g".repeat(40)]) {
    it(`lets a pending override replace peer approval with invalid reviewHead ${reviewHead}`, async () => {
      await withRepo(async ({ repo, home, headA }) => {
        await handOff(repo, home)
        await finishPeerReview(repo, home)
        const enforce = async () => enforceLocalReview(repo, await readProjectConfig(repo), {
          lane: { ...await laneA(repo), reviewHead }, laneId: "a", stage: "Creating a PR",
          headSha: reviewHead || headA,
        })
        await assert.rejects(enforce(), /peer approval covers .*but the PR head is/)
        await grantLocalReview(repo, home)
        await enforce()
        await enforce()
        assert.equal((await listActiveOverrides(repo)).length, 0)
        const consumed = (await readLaneEvents(repo, "a")).filter((event) => event.type === "override-consumed")
        assert.equal(consumed.length, 1)
        assert.equal(consumed[0].details.action, "local-review")
      })
    })
  }

  for (const scope of ["another lane", "repo"]) {
    it(`keeps a peer head mismatch refused with a pending grant for ${scope}`, async () => {
      await withRepo(async ({ repo, home, headA }) => {
        await handOff(repo, home)
        await finishPeerReview(repo, home)
        const headB = await commit(repo, "export const feature = 2\n")
        if (scope === "another lane") await grantLocalReview(repo, home, "b")
        else {
          // Simulate an older repo grant, which the multi-lane CLI no longer issues.
          await fs.mkdir(getRepoPaths(repo).overridesDir, { recursive: true })
          await fs.writeFile(path.join(getRepoPaths(repo).overridesDir, "repo-scope.json"), JSON.stringify({
            id: "repo-scope", action: "local-review", scope: "repo", laneId: "",
            requestedBy: "alpha", confirmedBy: "human", reason: "Old repo grant",
          }))
        }
        const pending = await listActiveOverrides(repo)
        for (const stage of ["Creating a PR", "Requesting bot review", "Applying bot clearance"]) {
          await assert.rejects(enforceLocalReview(repo, await readProjectConfig(repo), {
            lane: await laneA(repo), laneId: "a", stage, headSha: headB,
          }), (error) => {
            assert.match(error.message, /peer approval covers .*but the PR head is/)
            assert.ok(error.message.includes(headA) && error.message.includes(headB), error.message)
            return true
          })
        }
        assert.deepEqual(await listActiveOverrides(repo), pending)
        assert.equal((await readLaneEvents(repo, "a")).filter((event) => event.type === "override-consumed").length, 0)
      })
    })
  }

  it("refuses owner approval before creating or pushing a PR", async () => {
    await withRepo(async ({ repo, home, bare }) => {
      await handOff(repo, home)
      const denied = await btrain(["handoff", "resolve", "--lane", "a", "--summary", "Owner update"], { cwd: repo, home })
      assert.notEqual(denied.code, 0)
      assert.match(denied.stderr, /L8, enforced/)
      assert.equal((await laneA(repo)).status, "needs-review")
      await readyWithoutApproval(repo)
      assert.equal((await laneA(repo)).status, "ready-for-pr")
      await assert.rejects(runPrCreate(repo, { lane: "a", actor: "alpha" }), noPeerReview)
      await assert.rejects(git(bare, "show-ref", "--verify", "refs/heads/feat/gate"))
    })
  })

  it("blocks both ways to request bots when the PR was linked without local approval", async () => {
    await withRepo(async ({ repo, home, headA, baseSha }) => {
      await git(repo, "remote", "add", "upstream", "https://github.com/o/r.git")
      await linkPr(repo)
      await withGitHub(repo, headA, baseSha, async ({ posts }) => {
        await assert.rejects(request(repo), noPeerReview)
        await assert.rejects(poll(repo, { "request-review": true }), noPeerReview)
        assert.equal(await posts(), "")
      })
    })
  })

  for (const command of ["resolve", "request-changes"]) {
    it("binds single-handoff " + command + " to one bare reviewer pickup", async () => {
      await withRepo(async ({ repo, home }) => {
        const handoff = (args, agent = "beta") => btrain(["handoff", ...args], { cwd: repo, home, agent })
        const review = await handoff(["update", "--status", "needs-review", "--base", "main", "--no-dispatch", ...REVIEW_CONTEXT], "alpha")
        assert.equal(review.code, 0, review.stderr)
        const verdict = [command, "--summary", "reviewed"]
        if (command === "request-changes") verdict.push("--reason-code", "spec-mismatch")
        const early = await handoff(verdict)
        assert.notEqual(early.code, 0)
        assert.match(early.stderr, /btrain handoff`/)
        assert.doesNotMatch(early.stderr, /--lane/)
        await handoff([], "alpha")
        assert.equal((await readLaneEvents(repo)).some(e => e.type === "review-attempt"), false)
        for (let i = 0; i < 2; i++) {
          const pick = await handoff([])
          assert.equal(pick.code, 0, pick.stderr)
        }
        const result = await handoff(verdict)
        assert.equal(result.code, 0, result.stderr)
        const events = await readLaneEvents(repo)
        const starts = events.filter(e => e.type === "review-attempt")
        assert.equal(starts.length, 1)
        assert.equal(starts[0].laneId, "")
        assert.equal(starts[0].details.opened, "pickup")
        assert.equal(events.filter(e => e.type === "review-pickup").length, 1)
        assert.equal(events.findLast(e => e.type === command).details.attemptId, starts[0].details.attemptId)
      }, { single: true, custom: command === "request-changes" })
    })
  }

  for (const { mode, local, custom, stale } of [
    { mode: "local storage", local: true },
    { mode: "a custom path", custom: true },
    { mode: "a stale branch", stale: true },
  ]) {
    it("checks a single-handoff verdict from a linked worktree with " + mode, async () => {
      await withRepo(async ({ repo, home }) => {
        const linked = path.join(path.dirname(repo), "peer-tree")
        await git(repo, "worktree", "add", "--detach", linked, "HEAD")
        const review = await btrain(["handoff", "update", "--status", "needs-review", "--base", "main",
          "--no-dispatch", ...REVIEW_CONTEXT], { cwd: repo, home })
        assert.equal(review.code, 0, review.stderr)
        const peer = { cwd: linked, home, agent: "beta" }
        const pickup = await btrain(["handoff"], peer)
        assert.equal(pickup.code, 0, pickup.stderr)
        const id = (await readLaneEvents(repo)).find(e => e.type === "review-pickup")?.details.attemptId
        assert.ok(id)
        if (stale) await commit(repo, "export const feature = 2\n")
        const result = await btrain(["handoff", "resolve", "--summary", "checked"], peer)
        const resolved = (await readLaneEvents(repo)).findLast(e => e.type === "resolve")
        if (stale) {
          assert.notEqual(result.code, 0)
          assert.match(result.stderr, /review head changed/)
          assert.equal(resolved, undefined)
        } else {
          assert.equal(result.code, 0, result.stderr)
          assert.equal(resolved.details.attemptId, id)
        }
      }, { single: true, local, custom })
    })
  }

  it("does not pick up any lane from a multi-lane summary", async () => {
    await withRepo(async ({ repo, home }) => {
      await handOff(repo, home)
      const summary = await btrain(["handoff"], { cwd: repo, home, agent: "beta" })
      assert.equal(summary.code, 0, summary.stderr)
      assert.equal((await readLaneEvents(repo, "a")).some(e => e.type === "review-attempt"), false)
    })
  })

  it("allows single-lane re-review with an unchanged peer but refuses linked role changes", async () => {
    await withRepo(async ({ repo, home, headA, baseSha }) => {
      await git(repo, "remote", "add", "upstream", "https://github.com/o/r.git")
      const handoff = (args, agent = "alpha") => btrain(["handoff", ...args], { cwd: repo, home, agent })
      const review = ["update", "--status", "needs-review", "--base", "main", "--no-dispatch", ...REVIEW_CONTEXT]
      const accept = async (args, actor) => {
        const result = await handoff(args, actor)
        assert.equal(result.code, 0, result.stderr)
      }
      await accept(review)
      await accept([], "beta")
      await accept(["resolve", "--summary", "Peer checks passed"], "beta")
      await accept(["update", "--status", "pr-review", "--pr", "7"])
      await withGitHub(repo, headA, baseSha, async ({ setReview }) => {
        await setReview("CHANGES_REQUESTED")
        await runPrPoll(repo, { actor: "alpha", apply: true })
        assert.equal((await laneA(repo)).status, "changes-requested")
        const explicit = await handoff([...review, "--reviewer", "gamma"])
        assert.notEqual(explicit.code, 0)
        assert.match(explicit.stderr, /L10/)
        assert.equal((await laneA(repo)).status, "changes-requested")
        await accept([...review, "--reviewer", "beta"])
        assert.equal((await laneA(repo)).reviewer, "beta")
        // Preserve the recorded identity across a display-case change.
        const config = path.join(repo, ".btrain", "project.toml")
        await fs.writeFile(config, (await fs.readFile(config, "utf8")).replaceAll('"beta"', '"BETA"'))
        await accept(review)
        assert.equal((await laneA(repo)).status, "needs-review")
        const events = await readLaneEvents(repo)
        const backup = await assignBackupReviewer(repo, { actor: "alpha", reviewer: "gamma" })
        assert.equal(backup.ok, false)
        assert.match(backup.reason, /L10/)
        assert.deepEqual(await readLaneEvents(repo), events)
        assert.equal((await laneA(repo)).reviewer, "beta")
      })
    }, { single: true, third: true })
  })

  for (const single of [false, true]) {
    it(`rechecks ${single ? "single-handoff" : "multi-lane"} role authority after a concurrent ownership round trip`, async (t) => {
      await withRepo(async ({ repo, home }) => {
        const lane = single ? "" : "a"
        const mkdir = fs.mkdir
        let published
        // Interleave two real CLI writes just before the publication mutex.
        t.mock.method(fs, "mkdir", async (file, ...args) => {
          const name = path.basename(file)
          const publishing = single ? name.includes(".md.lock.pending-") : name.startsWith("locks.json.lock.pending-")
          if (publishing && !published) {
            for (const [agent, owner] of [["alpha", "gamma"], ["gamma", "alpha"]]) {
              const result = await btrain(["handoff", "update", ...(single ? [] : ["--lane", lane]), "--owner", owner], { cwd: repo, home, agent })
              assert.equal(result.code, 0, result.stderr)
            }
            published = await readLaneEvents(repo, lane)
          }
          return mkdir(file, ...args)
        })
        await assert.rejects(patchHandoff(repo, {
          lane, actor: "alpha", status: "needs-review", reviewer: "gamma", base: "main",
          "no-dispatch": true, preflight: "read the lane", changed: "src/a/feature.mjs",
          verification: ["node --test", "[X] code-simplifier passed"], gap: "none",
          why: "check role authority", "review-ask": "check the race",
        }), /reassignment inputs changed before publication/)
        assert.ok(published)
        assert.deepEqual(await readLaneEvents(repo, lane), published)
        assert.equal((await laneA(repo)).reviewer, "beta")
      }, { single, third: true })
    })
  }

  it("retains the linked lane reviewer after a roster rename or removal", async () => {
    await withRepo(async ({ repo, home, headA, baseSha }) => {
      await git(repo, "remote", "add", "upstream", "https://github.com/o/r.git")
      await handOff(repo, home)
      await finishPeerReview(repo, home)
      await linkApprovedPr(repo, home)
      await withGitHub(repo, headA, baseSha, async ({ setReview }) => {
        await setReview("CHANGES_REQUESTED")
        await poll(repo, { apply: true })
        const resume = await btrain(["handoff", "update", "--lane", "a", "--status", "in-progress"], { cwd: repo, home, agent: "alpha" })
        assert.equal(resume.code, 0, resume.stderr)
        const repeat = await btrain(["handoff", "update", "--lane", "a", "--status", "needs-review",
          "--owner", "alpha", "--reviewer", "beta", "--base", "main", "--no-dispatch", ...REVIEW_CONTEXT],
          { cwd: repo, home, agent: "alpha" })
        assert.equal(repeat.code, 0, repeat.stderr)
        assert.equal((await laneA(repo)).reviewer, "beta")
        assert.equal((await readLaneEvents(repo, "a")).at(-1).details["role-advisory"], undefined)
        const config = path.join(repo, ".btrain", "project.toml")
        const original = await fs.readFile(config, "utf8")
        for (const name of ["BETA", "delta"]) {
          await fs.writeFile(config, original.replaceAll('"beta"', JSON.stringify(name)))
          await handOff(repo, home)
          assert.equal((await laneA(repo)).reviewer, "beta")
        }
      })
    }, { third: true })
  })

  it("requires fresh local review after bot feedback before requests or clearance", async () => {
    await withRepo(async ({ repo, home, headA, baseSha }) => {
      await git(repo, "remote", "add", "upstream", "https://github.com/o/r.git")
      await handOff(repo, home)
      await finishPeerReview(repo, home)
      await linkApprovedPr(repo, home)
      await withGitHub(repo, headA, baseSha, async ({ setReview, posts }) => {
        await setReview("CHANGES_REQUESTED")
        await poll(repo, { apply: true })
        assert.equal((await laneA(repo)).status, "changes-requested")

        await linkPr(repo)
        await assert.rejects(request(repo), noPeerReview)
        assert.equal(await posts(), "")
        await setReview("APPROVED")
        await assert.rejects(poll(repo, { apply: true }), noPeerReview)
        assert.equal((await laneA(repo)).status, "pr-review")

        await handOff(repo, home)
        await finishPeerReview(repo, home)
        await linkApprovedPr(repo, home)
        await request(repo)
        assert.match(await posts(), /@codex review/)
        await poll(repo, { apply: true })
        assert.equal((await laneA(repo)).status, "ready-to-merge")
      })
    })
  })

  it("refuses all three stages even with a legacy disabled feature setting", async () => {
    await withRepo(async ({ repo, home, headA, baseSha }) => {
      const configPath = path.join(repo, ".btrain", "project.toml")
      const config = await fs.readFile(configPath, "utf8")
      await fs.writeFile(configPath, config.includes("[features]")
        ? config.replace("[features]", "[features]\nlocal_review = false")
        : config + "\n[features]\nlocal_review = false\n")
      assert.equal((await readProjectConfig(repo)).features.local_review, false)
      await handOff(repo, home)
      await readyWithoutApproval(repo)
      await assert.rejects(runPrCreate(repo, { lane: "a", actor: "alpha" }), noPeerReview)
      await git(repo, "remote", "add", "upstream", "https://github.com/o/r.git")
      await linkPr(repo)
      await withGitHub(repo, headA, baseSha, async ({ posts, setReview }) => {
        await assert.rejects(request(repo), noPeerReview)
        await assert.rejects(poll(repo, { "request-review": true }), noPeerReview)
        await setReview("APPROVED")
        await assert.rejects(poll(repo, { apply: true }), noPeerReview)
        assert.equal((await laneA(repo)).status, "pr-review")
        assert.equal(await posts(), "")
      })
    })
  })

  it("consumes one audited override for creation, requests, and clearance in one PR cycle", async () => {
    await withRepo(async ({ repo, home, headA, baseSha }) => {
      await handOff(repo, home)
      await readyWithoutApproval(repo)
      await grantLocalReview(repo, home)
      const headB = await commit(repo, "export const feature = 2\n")
      assert.equal((await laneA(repo)).reviewHead, headA)
      await withGitHub(repo, headB, baseSha, async ({ posts, setReview }) => {
        await runPrCreate(repo, { lane: "a", actor: "alpha", bots: "all" })
        assert.equal((await listActiveOverrides(repo)).length, 0)
        await request(repo)
        await setReview("APPROVED")
        await poll(repo, { apply: true })
        assert.equal((await laneA(repo)).status, "ready-to-merge")
        assert.match(await posts(), /@codex review/)
      })
      const consumed = (await readLaneEvents(repo, "a")).filter((event) => event.type === "override-consumed")
      assert.equal(consumed.length, 1)
      assert.equal(consumed[0].laneId, "a")
      assert.equal(consumed[0].details.action, "local-review")
      assert.equal(consumed[0].details.scope, "lane")
      assert.equal(consumed[0].details.requestedBy, "alpha")
      assert.equal(consumed[0].details.confirmedBy, "human")
      assert.equal(consumed[0].details.reason, "Reviewer unavailable for this cycle")
      assert.equal((await readLaneEvents(repo)).filter((event) => event.type === "override-consumed").length, 0)
    })
  })

  for (const status of ["in-progress", "needs-review"]) {
    for (const target of ["ready-for-pr", "pr-review"]) {
      it(`rejects an override consumed during ${status} after a direct update to ${target}`, async () => {
        await withRepo(async ({ repo, home }) => {
          if (status === "needs-review") await handOff(repo, home)
          await grantLocalReview(repo, home)
          const consumed = await btrain(["override", "consume", "--action", "local-review", "--lane", "a"], { cwd: repo, home })
          assert.equal(consumed.code, 0, consumed.stderr)
          const update = await btrain([
            "handoff", "update", "--lane", "a", "--status", target,
            ...(target === "pr-review" ? ["--pr", "7"] : []),
          ], { cwd: repo, home })
          assert.equal((await listActiveOverrides(repo)).length, 0)
          // A consumed grant is not an approval, so neither gate admits the
          // lane: the link gate turns back `--pr` from every source status,
          // and spec 023 WS3 retired the L4 slice that used to carry a direct
          // write to ready-for-pr.
          assert.equal(update.code, 1, update.stdout)
          assert.match(update.stderr, target === "pr-review"
            ? /Local peer review must finish before linking a PR\./
            : /L4, enforced/)
          assert.equal((await laneA(repo)).status, status)
          if (target === "pr-review") return
          // The records the old write left still reach the event fold,
          // preserving coverage of overrides consumed before the PR cycle.
          await readyWithoutApproval(repo)
          await assert.rejects(gate(repo), noPeerReview)
        })
      })
    }
  }

  for (const withdrawal of ["claim", "request-changes", "watchdog-repair", "resolved", "missing-grant"]) {
    it(`retires a pending grant after ${withdrawal} without authorizing the owner`, async () => {
      await withRepo(async ({ repo, home }) => {
        if (withdrawal === "request-changes") await handOff(repo, home)
        await grantLocalReview(repo, home)
        const [pending] = await listActiveOverrides(repo)
        const log = path.join(getRepoPaths(repo).eventsDir, "lane-a.jsonl")
        if (withdrawal === "claim") {
          const abandon = await btrain(["handoff", "update", "--lane", "a", "--status", "idle"], { cwd: repo, home })
          assert.equal(abandon.code, 0, abandon.stderr)
          const result = await btrain(["handoff", "claim", "--lane", "a", "--task", "unrelated work",
            "--owner", "alpha", "--reviewer", "beta", "--files", "src/a/"], { cwd: repo, home })
          assert.equal(result.code, 0, result.stderr)
        } else if (withdrawal === "request-changes") {
          const pickup = await btrain(["handoff", "--lane", "a"], { cwd: repo, home, agent: "beta" })
          assert.equal(pickup.code, 0, pickup.stderr)
          const result = await btrain(["handoff", "request-changes", "--lane", "a", "--summary", "Fix it",
            "--reason-code", "regression-risk"], { cwd: repo, home, agent: "beta" })
          assert.equal(result.code, 0, result.stderr)
        } else if (withdrawal === "missing-grant") {
          const events = (await readLaneEvents(repo, "a")).filter((event) => event.type !== "override-granted")
          await fs.writeFile(log, events.map(JSON.stringify).join("\n") + "\n")
        } else {
          // No status and reversed clocks must not hide a withdrawal.
          await fs.appendFile(log, JSON.stringify({ type: withdrawal === "resolved" ? "resolve" : withdrawal,
            laneId: "a", at: "1900-01-01T00:00:00Z",
            ...(withdrawal === "resolved" ? { after: { status: "resolved" } } : {}),
          }) + "\n")
        }
        await handOff(repo, home)
        await readyWithoutApproval(repo)
        assert.equal((await laneA(repo)).status, "ready-for-pr")
        await assert.rejects(gate(repo), /grant.*(predates|missing).*new grant/i)
        assert.equal((await listActiveOverrides(repo)).length, 0)
        const events = await readLaneEvents(repo, "a")
        assert.equal(events.filter((event) => event.type === "override-consumed").length, 0)
        assert.ok(events.some((event) => event.type === "override-retired" && event.details.overrideId === pending.id))
        await assert.rejects(gate(repo), noPeerReview)
        await grantLocalReview(repo, home)
        await gate(repo)
      })
    })
  }

  async function enterUnapprovedCycle(repo, home, status) {
    if (status === "idle" || status === "resolved") {
      const claim = await btrain(["handoff", "claim", "--lane", "a", "--task", "next cycle",
        "--owner", "alpha", "--reviewer", "beta", "--files", "src/a/"], { cwd: repo, home })
      assert.equal(claim.code, 0, claim.stderr)
    }
    await readyWithoutApproval(repo)
    await linkPr(repo)
  }

  for (const status of ["idle", "in-progress", "needs-review", "changes-requested", "repair-needed", "resolved", "ready-for-pr", "pr-review", "ready-to-merge"]) {
    it(`checks hand-run consumption at ${status}`, async () => {
      await withRepo(async ({ repo, home }) => {
        await setFixtureStatus(repo, home, status)
        await grantLocalReview(repo, home)
        const consumed = await btrain(["override", "consume", "--action", "local-review", "--lane", "a"], { cwd: repo, home })
        assert.equal(consumed.code, 0, consumed.stderr)
        if (["ready-for-pr", "pr-review", "ready-to-merge"].includes(status)) await gate(repo)
        else {
          await assert.rejects(gate(repo), noPeerReview)
          await enterUnapprovedCycle(repo, home, status)
          await assert.rejects(gate(repo), noPeerReview)
        }
      })
    })

    it(`retires a stale hand-run grant at ${status}`, async () => {
      await withRepo(async ({ repo, home }) => {
        await setFixtureStatus(repo, home, status)
        await grantLocalReview(repo, home)
        await fs.appendFile(path.join(getRepoPaths(repo).eventsDir, "lane-a.jsonl"), JSON.stringify({ type: "claim", laneId: "a" }) + "\n")
        const consumed = await btrain(["override", "consume", "--action", "local-review", "--lane", "a"], { cwd: repo, home })
        assert.equal(consumed.code, 1, consumed.stderr)
        assert.match(consumed.stderr, /stale grant was retired without authorization/)
        assert.equal((await listActiveOverrides(repo)).length, 0)
        await enterUnapprovedCycle(repo, home, status)
        await assert.rejects(gate(repo), noPeerReview)
      })
    })
  }

  it("rejects an idle-lane grant after the lane is claimed", async () => {
    await withRepo(async ({ repo, home }) => {
      const idle = await btrain(["handoff", "update", "--lane", "a", "--status", "idle"], { cwd: repo, home })
      assert.equal(idle.code, 0, idle.stderr)
      await grantLocalReview(repo, home)
      const claim = await btrain(["handoff", "claim", "--lane", "a", "--task", "new work", "--owner", "alpha", "--reviewer", "beta", "--files", "src/a/"], { cwd: repo, home })
      assert.equal(claim.code, 0, claim.stderr)
      await linkPr(repo)
      await assert.rejects(gate(repo), /new grant is needed/)
    })
  })

  for (const field of ["owner", "reviewer"]) {
    it(`keeps a same-claim work grant after rejected ${field} reassignment during pr-review`, async () => {
      await withRepo(async ({ repo, home }) => {
        await linkPr(repo)
        await grantLocalReview(repo, home)
        const update = await btrain(["handoff", "update", "--lane", "a", `--${field}`, field === "owner" ? "beta" : "alpha"], { cwd: repo, home })
        assert.equal(update.code, 1)
        assert.match(update.stderr, /spec 015 L10, enforced/)
        await gate(repo)
        await gate(repo)
        assert.equal((await readLaneEvents(repo, "a")).filter((event) => event.type === "override-consumed").length, 1)
      })
    })
  }

  for (const status of ["in-progress", "needs-review"]) {
    for (const field of ["owner", "reviewer"]) {
      it(`retires a pending grant after ${field} reassignment during ${status}`, async () => {
        await withRepo(async ({ repo, home }) => {
          await setFixtureStatus(repo, home, status)
          await grantLocalReview(repo, home)
          const [pending] = await listActiveOverrides(repo)
          const update = await btrain(["handoff", "update", "--lane", "a", `--${field}`,
            "gamma"], { cwd: repo, home })
          assert.equal(update.code, 0, update.stderr)
          await readyWithoutApproval(repo)
          await assert.rejects(gate(repo), (error) => {
            assert.match(error.message, /new claim, change request, watchdog repair, or any non-PR status after the grant/)
            assert.match(error.message, /missing grant event/)
            assert.match(error.message, /Grant from a PR status/)
            return true
          })
          assert.equal((await listActiveOverrides(repo)).length, 0)
          const events = await readLaneEvents(repo, "a")
          assert.ok(events.some((event) => event.type === "override-retired" && event.details.overrideId === pending.id))
          assert.equal(events.filter((event) => event.type === "override-consumed").length, 0)
          await assert.rejects(gate(repo), noPeerReview)
        }, { third: true })
      })
    }
  }

  // M1. Earlier claim/status events masked a fail-open initial state when only the grant event was removed.
  it("retires and denies a pending grant when the entire lane event log is absent", async () => {
    await withRepo(async ({ repo, home }) => {
      await linkPr(repo)
      await grantLocalReview(repo, home)
      const [pending] = await listActiveOverrides(repo)
      await fs.rm(path.join(getRepoPaths(repo).eventsDir, "lane-a.jsonl"))
      await assert.rejects(gate(repo), /stale grant was retired without authorization/)
      assert.equal((await listActiveOverrides(repo)).length, 0)
      const events = await readLaneEvents(repo, "a")
      assert.ok(events.some((event) => event.type === "override-retired" && event.details.overrideId === pending.id))
      assert.equal(events.filter((event) => event.type === "override-consumed").length, 0)
      await assert.rejects(gate(repo), noPeerReview)
    })
  })

  it("allows only one pending grant even with concurrent requests", async () => {
    await withRepo(async ({ repo, home }) => {
      const args = ["override", "grant", "--action", "local-review", "--lane", "a", "--requested-by", "alpha", "--confirmed-by", "human", "--reason", "Same work"]
      const results = await Promise.all([btrain(args, { cwd: repo, home }), btrain(args, { cwd: repo, home })])
      assert.deepEqual(results.map((result) => result.code).sort(), [0, 1])
      assert.match(results.find((result) => result.code === 1).stderr, /active override already exists/)
      assert.equal((await listActiveOverrides(repo)).length, 1)
    })
  })

  it("uses and withdraws a repo-scoped grant in a single-lane repository", async () => {
    await withRepo(async ({ repo, home }) => {
      await seedLaneSnapshot(repo, { status: "ready-for-pr", single: true })
      const grant = await btrain(["override", "grant", "--action", "local-review", "--requested-by", "alpha", "--confirmed-by", "human", "--reason", "Single work"], { cwd: repo, home })
      assert.equal(grant.code, 0, grant.stderr)
      const singleGate = async () => enforceLocalReview(repo, await readProjectConfig(repo), { lane: await laneA(repo), laneId: "", stage: "Create PR" })
      await singleGate()
      await singleGate()
      const events = await readLaneEvents(repo)
      assert.ok(events.some((event) => event.type === "override-granted" && event.details.scope === "repo"))
      await fs.appendFile(path.join(getRepoPaths(repo).eventsDir, "repo.jsonl"), JSON.stringify({ type: "request-changes" }) + "\n")
      await assert.rejects(singleGate(), noPeerReview)
    }, { single: true })
  })

  for (const transition of ["needs-review"]) {
    it(`checks a consumed grant after ${transition}`, async () => {
      await withRepo(async ({ repo, home }) => {
        await linkPr(repo)
        await grantLocalReview(repo, home)
        await gate(repo)
        if (transition === "needs-review") await handOff(repo, home)
        await readyWithoutApproval(repo)
        await linkPr(repo)
        await assert.rejects(gate(repo), noPeerReview)
      })
    })
  }

  for (const consumed of [false, true]) {
    it(`withdraws a ${consumed ? "consumed" : "pending"} grant after PR close and re-claim`, async () => {
      await withRepo(async ({ repo, home, headA, baseSha }) => {
        await git(repo, "remote", "add", "upstream", "https://github.com/o/r.git")
        await linkPr(repo)
        await grantLocalReview(repo, home)
        if (consumed) await gate(repo)
        await withGitHub(repo, headA, baseSha, async ({ setState }) => {
          await setState("CLOSED")
          await poll(repo, { apply: true })
          assert.equal((await laneA(repo)).status, "resolved")
          await setState("OPEN")
          const claim = await btrain(["handoff", "claim", "--lane", "a", "--task", "Reopened work", "--owner", "alpha", "--reviewer", "beta", "--files", "src/a/"], { cwd: repo, home })
          assert.equal(claim.code, 0, claim.stderr)
          await linkPr(repo)
          await assert.rejects(gate(repo), consumed ? noPeerReview : /new grant is needed/)
        })
      })
    })
  }

  it("requires a lane when granting a local-review override in a multi-lane repo", async () => {
    await withRepo(async ({ repo, home }) => {
      const result = await btrain(["override", "grant", "--action", "local-review", "--requested-by", "alpha",
        "--confirmed-by", "human", "--reason", "Reviewer unavailable"], { cwd: repo, home })
      assert.notEqual(result.code, 0)
      assert.match(result.stderr, /requires --lane/)
    })
  })

  it("does not consume an override for another lane or at repo scope", async () => {
    await withRepo(async ({ repo, home }) => {
      await linkPr(repo)
      await grantLocalReview(repo, home, "b")
      // Simulate a pre-existing repo-scoped grant. The CLI must reject new ones.
      await fs.writeFile(path.join(getRepoPaths(repo).overridesDir, "repo-scope.json"), JSON.stringify({
        id: "repo-scope", action: "local-review", scope: "repo", laneId: "",
        requestedBy: "alpha", confirmedBy: "human", reason: "Old repo grant",
      }))
      await assert.rejects(gate(repo), noPeerReview)
      assert.equal((await listActiveOverrides(repo)).length, 2)
      assert.equal((await readLaneEvents(repo, "a")).filter((event) => event.type === "override-consumed").length, 0)
    })
  })

  for (const withdrawal of ["claim", "request-changes", "watchdog-repair", "status"]) {
    it(`withdraws a consumed override after ${withdrawal}`, async () => {
      await withRepo(async ({ repo, home }) => {
        await linkPr(repo)
        await grantLocalReview(repo, home)
        await gate(repo)
        // Keep the current PR status to prove the event history withdraws approval.
        await fs.appendFile(path.join(getRepoPaths(repo).eventsDir, "lane-a.jsonl"), JSON.stringify({
          type: withdrawal, laneId: "a", ...(withdrawal === "status" ? { after: { status: "in-progress" } } : {}),
        }) + "\n")
        await assert.rejects(gate(repo), noPeerReview)
        assert.equal((await listActiveOverrides(repo)).length, 0)
      })
    })
  }
})

// The two reviewers a fallback must clear: the assigned peer and the
// configured backup, as `[review].reviewer_order` names them.
async function withBackupReviewer(repo) {
  const configPath = path.join(repo, ".btrain", "project.toml")
  const config = await fs.readFile(configPath, "utf8")
  await fs.writeFile(configPath, `${config}\n[review]\nreviewer_order = ["beta", "gamma"]\n`)
}

// The provider's own channel for each executable: Codex reports a terminal
// failure as a structured `--json` event, the Cursor CLI writes its limit line
// on stderr and keeps stdout for JSON system and user events. A merged
// transcript is never a channel, so neither helper builds one.
async function providerChannel(file, { lines = 0 } = {}) {
  const text = await sample(file)
  if (file.startsWith("codex")) return { providerEvents: text }
  const before = Array.from({ length: lines }, (_, index) => `warn ${index}`).join("\n")
  return { providerStderr: before ? `${before}\n${text}` : text }
}

async function quotaEvidence(agent, file, { exitCode = 1, observedAt = new Date().toISOString(), ...rest } = {}) {
  const built = buildReviewerUnavailableEvidence({
    agent,
    executable: file.startsWith("codex") ? "codex" : "agent",
    exitCode,
    ...await providerChannel(file, { lines: 1 }),
    source: EVIDENCE_SOURCE_RUNNER_EXIT,
    observedAt,
    ...rest,
  })
  assert.equal(built.ok, true, JSON.stringify(built))
  return built.evidence
}

// Both reviewers out of usage, which is what authorizes the fallback.
async function bothReviewersOutOfUsage(options = {}) {
  return [
    await quotaEvidence("beta", "codex-usage-limit.txt", options),
    await quotaEvidence("gamma", "cursor-weekly-usage-limit.txt", options),
  ]
}

const fallbackCurrent = (events, options) => Boolean(localReviewFallbackState(events, options))

describe("reviewer dispatch policy text", () => {
  it("bans every GitHub route and names the two commands that end the job", () => {
    const prompt = buildReviewerDispatchPrompt("bth", { laneId: "a" })
    assert.match(prompt, /^bth\n/)
    assert.match(prompt, /Do not write anything on the pull request/)
    assert.match(prompt, /gh pr comment/)
    assert.match(prompt, /gh pr review/)
    assert.match(prompt, /@codex review/)
    assert.match(prompt, /btrain handoff resolve --lane a/)
    assert.match(prompt, /btrain handoff request-changes --lane a/)
    for (const line of REVIEWER_DISPATCH_POLICY_LINES) {
      if (!line.startsWith("End this job")) assert.ok(prompt.includes(line), line)
    }
  })

  // The prompt forbids it, and the CLI refuses it: a reviewer whose turn is
  // the local review cannot ask the GitHub bots to review instead. The lane is
  // `needs-review`, which is not a PR status, so every bot route is closed.
  it("refuses a bot-review request during the reviewer's own turn", async () => {
    await withRepo(async ({ repo, home, headA, baseSha }) => {
      await handOff(repo, home)
      assert.equal((await laneA(repo)).status, "needs-review")
      await withGitHub(repo, headA, baseSha, async ({ posts }) => {
        const request = await btrain(["pr", "request-review", "--lane", "a", "--bots", "all"], { cwd: repo, home, agent: "beta" })
        assert.equal(request.code, 1, `${request.stdout}\n${request.stderr}`)
        assert.match(`${request.stdout}\n${request.stderr}`, /lane owner \(alpha\)/)
        assert.equal(await posts(), "")
      })
    })
  })

  // The same ban after the reviewer's verdict. Approving moves the lane into
  // the PR flow, which opens every bot route to the *owner* — and a dispatched
  // reviewer runs in the same repository with `btrain pr` available to it. The
  // request path is the owner's, so it refuses the lane's reviewer by identity,
  // through `pr request-review` and through `pr poll --request-review`, and
  // posts nothing before refusing.
  const REVIEWER_RUNNER_ENV = {
    BTRAIN_AGENT: "beta",
    BTRAIN_LANE: "a",
    BTRAIN_LANE_LOCKED: "1",
    BTRAIN_LOOP_ACTIVE: "1",
  }

  it("refuses a bot-review request from the lane's reviewer after it approved", async () => {
    await withRepo(async ({ repo, home, headA, baseSha }) => {
      await handOff(repo, home)
      await finishPeerReview(repo, home)
      // A GitHub remote, so the poll resolves the repository from the lane's
      // own checkout instead of asking `gh` for it.
      await git(repo, "remote", "add", "upstream", "https://github.com/o/r.git")
      await linkApprovedPr(repo, home)
      assert.equal((await laneA(repo)).status, "pr-review")
      await withGitHub(repo, headA, baseSha, async ({ posts }) => {
        for (const args of [
          ["pr", "request-review", "--lane", "a", "--bots", "all"],
          ["pr", "poll", "--lane", "a", "--request-review", "--bots", "all"],
        ]) {
          const refused = await btrain(args, { cwd: repo, home, agent: "beta", env: REVIEWER_RUNNER_ENV })
          const output = `${refused.stdout}\n${refused.stderr}`
          assert.notEqual(refused.code, 0, output)
          assert.match(output, /lane owner \(alpha\)/i, output)
          assert.equal(await posts(), "", `${args.join(" ")} posted to GitHub\n${output}`)
        }

        // The owner's own request is untouched.
        const owner = await btrain(["pr", "request-review", "--lane", "a", "--bots", "all"], { cwd: repo, home })
        assert.equal(owner.code, 0, `${owner.stdout}\n${owner.stderr}`)
        assert.match(await posts(), /@codex review/)
      })
    })
  })

  // `btrain pr create` pushes the branch, opens the PR, and links the lane
  // before it ever asks who is running it: the role was checked only inside the
  // bot-request step, which runs last and not at all under `--bots none`. So a
  // reviewer could publish and open the PR for the very lane it was reviewing.
  // The guard belongs on the command, next to the lane it selected and ahead of
  // git and GitHub.
  it("refuses `btrain pr create` from the lane's reviewer before it publishes anything", async () => {
    await withRepo(async ({ repo, home, headA, baseSha, bare }) => {
      await handOff(repo, home)
      await finishPeerReview(repo, home)
      assert.equal((await laneA(repo)).status, "ready-for-pr")
      await withGitHub(repo, headA, baseSha, async ({ posts }) => {
        const unpublished = async (why) => {
          assert.equal(await git(bare, "branch", "--list", "feat/gate"), "", why)
          const lane = await laneA(repo)
          assert.equal(lane.status, "ready-for-pr", why)
          assert.ok(!String(lane.prNumber || "").trim(), `${why}: linked to PR ${lane.prNumber}`)
          assert.equal(await posts(), "", why)
        }

        // The bot flags decide nothing: the refusal is the identity, so it
        // lands the same way with the step that posts and the one that does
        // not. Nor does the `--actor` label — naming the owner does not make
        // the reviewer's process the owner, and that conflict is refused here
        // instead of at the lane write, which used to reject it only after the
        // push and `gh pr create` had already published the branch and opened
        // the PR.
        for (const bots of ["none", "all"]) {
          for (const actorArgs of [[], ["--actor", "alpha"]]) {
            const args = ["pr", "create", "--lane", "a", "--bots", bots, ...actorArgs]
            const refused = await btrain(args, { cwd: repo, home, agent: "beta", env: REVIEWER_RUNNER_ENV })
            const output = `${refused.stdout}\n${refused.stderr}`
            const why = args.join(" ")
            assert.notEqual(refused.code, 0, output)
            assert.doesNotMatch(output, /pull\/7/, output)
            await unpublished(why)
            assert.match(output, /pr create/, `${why}\n${output}`)
            assert.match(output, /lane owner \(alpha\)/i, `${why}\n${output}`)
          }
        }

        // The variant that opened a real PR on PR #163 before failing at the
        // link: a writer running create for a lane it does not own. The actor
        // it names disagrees with the lane's owner, and that is caught before
        // the push rather than after `gh pr create`.
        const mismatch = await btrain(["pr", "create", "--lane", "a", "--bots", "none", "--actor", "beta"], { cwd: repo, home })
        const mismatchOutput = `${mismatch.stdout}\n${mismatch.stderr}`
        assert.notEqual(mismatch.code, 0, mismatchOutput)
        await unpublished("an actor that is not the lane owner")
        assert.doesNotMatch(mismatchOutput, /pull\/7/, mismatchOutput)

        // And through the programmatic entry point, where there may be no
        // runtime agent to detect: the named actor is then all btrain has, and
        // a non-owner still cannot publish on the lane's behalf.
        await assert.rejects(runPrCreate(repo, { lane: "a", actor: "beta", bots: "none" }), /btrain pr create/)
        await unpublished("a programmatic non-owner actor")

        const outsider = await btrain(["pr", "create", "--lane", "a", "--bots", "none"], {
          cwd: repo, home, agent: "unconfigured-agent",
        })
        assert.notEqual(outsider.code, 0, outsider.stdout + outsider.stderr)
        assert.match(outsider.stderr, /lane owner \(alpha\)/)
        await unpublished("an unconfigured runtime agent")

        // The owner's own create is untouched, and it is what publishes.
        const created = await btrain(["pr", "create", "--lane", "a", "--bots", "none"], { cwd: repo, home })
        assert.equal(created.code, 0, `${created.stdout}\n${created.stderr}`)
        assert.equal((await laneA(repo)).status, "pr-review")
        assert.equal(await git(bare, "branch", "--list", "feat/gate"), "feat/gate")
      })
    })
  })

  it("requires an owner to link and close out a merged PR", async () => {
    await withRepo(async ({ repo, home, headA, baseSha }) => {
      await git(repo, "remote", "add", "upstream", "https://github.com/o/r.git")
      await handOff(repo, home)
      await finishPeerReview(repo, home)
      const ready = await btrain(["handoff", "--lane", "a"], { cwd: repo, home })
      assert.match(ready.stdout, /alpha: create the PR/)

      const link = ["handoff", "update", "--lane", "a", "--status", "pr-review", "--pr", "7"]
      const refusedLink = await btrain(link, { cwd: repo, home, agent: "beta" })
      assert.notEqual(refusedLink.code, 0)
      assert.match(refusedLink.stderr, /lane owner \(alpha\)/)
      assert.equal((await laneA(repo)).status, "ready-for-pr")

      await linkApprovedPr(repo, home)
      await withGitHub(repo, headA, baseSha, async ({ setReview, setState }) => {
        await setReview("APPROVED")
        const apply = ["pr", "poll", "--lane", "a", "--apply"]
        const cleared = await btrain(apply, { cwd: repo, home })
        assert.equal(cleared.code, 0, cleared.stderr)
        assert.match((await laneA(repo)).nextAction, /alpha:.*wait for the coordinator/)
        const guidance = await btrain(["handoff", "--lane", "a"], { cwd: repo, home })
        assert.match(guidance.stdout, /alpha:.*wait for the coordinator/)

        await setState("MERGED")
        const refusedMerge = await btrain(apply, { cwd: repo, home, agent: "beta" })
        assert.notEqual(refusedMerge.code, 0)
        assert.match(refusedMerge.stderr, /lane owner \(alpha\)/)
        assert.equal((await laneA(repo)).status, "ready-to-merge")

        const merged = await btrain(apply, { cwd: repo, home })
        assert.equal(merged.code, 0, merged.stderr)
        assert.equal((await laneA(repo)).status, "resolved")
      })
    })
  })

  it("keeps the ban in a single-lane repository, with no lane argument", () => {
    const prompt = buildReviewerDispatchPrompt("bth")
    assert.match(prompt, /`btrain handoff resolve --summary "\.\.\."`/)
    assert.doesNotMatch(prompt, /--lane/)
  })
})

// Proof of a provider outage comes from the provider, through a channel an
// agent inside the run cannot write: Codex's terminal `--json` failure events
// and the Cursor CLI's own stderr. The reviewer probed Cursor CLI
// 2026.12.01-2cce722 (`agent -p --mode ask --trust --output-format
// stream-json`): stdout carried only JSON system/init and user events, while
// the exact `ActionRequiredError` line arrived on stderr with exit 1.
describe("provider quota proof comes from the provider's own channel", () => {
  it("accepts the Cursor limit line on provider stderr with a failing exit", async () => {
    const quota = classifyProviderQuota({
      executable: "agent",
      exitCode: 1,
      ...await providerChannel("cursor-weekly-usage-limit.txt"),
    })
    assert.equal(quota.kind, "quota")
    assert.equal(quota.channel, PROVIDER_QUOTA_CHANNELS.STDERR)
    assert.match(quota.excerpt, /^ActionRequiredError: Weekly usage limit reached/)
  })

  it("accepts a terminal Codex failure event with a failing exit", async () => {
    const quota = classifyProviderQuota({
      executable: "codex",
      exitCode: 1,
      ...await providerChannel("codex-usage-limit.txt"),
    })
    assert.equal(quota.kind, "quota")
    assert.equal(quota.channel, PROVIDER_QUOTA_CHANNELS.EVENTS)
    assert.match(quota.excerpt, /usage limit/i)
  })

  it("ignores the runner's stdout, even when it holds the fixture verbatim", async () => {
    const copied = await sample("cursor-weekly-usage-limit.txt")
    for (const extra of [
      { providerStdout: copied },
      { stdout: copied },
      { tail: copied },
      { output: copied },
    ]) {
      const quota = classifyProviderQuota({
        executable: "agent",
        exitCode: 1,
        providerStderr: "Error: the review job crashed",
        ...extra,
      })
      assert.equal(quota, null, `stdout must not be a channel: ${JSON.stringify(extra).slice(0, 80)}`)
    }
  })

  it("refuses a killed runner, a timed-out dispatch, and a generic crash", async () => {
    const codex = await providerChannel("codex-usage-limit.txt")
    const cursor = await providerChannel("cursor-weekly-usage-limit.txt")
    // A kill reports no exit code. The events it left behind are not proof.
    assert.equal(classifyProviderQuota({ executable: "codex", exitCode: null, ...codex }), null)
    assert.equal(classifyProviderQuota({ executable: "agent", exitCode: null, ...cursor }), null)
    // The loop runner maps a SIGKILLed close to exit 1 and reports timed-out.
    assert.equal(classifyProviderQuota({ executable: "codex", exitCode: 1, timedOut: true, ...codex }), null)
    assert.equal(classifyProviderQuota({ executable: "agent", exitCode: 1, timedOut: true, ...cursor }), null)
    // A clean exit is not an outage either, whatever the channel says.
    assert.equal(classifyProviderQuota({ executable: "codex", exitCode: 0, ...codex }), null)
    assert.equal(classifyProviderQuota({ executable: "agent", exitCode: 0, ...cursor }), null)
    // A generic crash and a network error are failures, not quota errors.
    for (const text of ["Error: something went wrong", "Error: socket hang up\nfetch failed", "Killed"]) {
      assert.equal(classifyProviderQuota({ executable: "agent", exitCode: 1, providerStderr: text }), null, text)
    }
  })

  it("refuses the fixture wording when an agent item carries it", async () => {
    const copied = (await sample("codex-usage-limit.txt")).trim()
    for (const event of [
      { type: "item.completed", item: { type: "agent_message", text: copied } },
      { type: "item.completed", item: { type: "command_execution", aggregated_output: copied } },
      { type: "agent_message_delta", delta: copied },
      { type: "item.started", item: { type: "reasoning", text: copied } },
    ]) {
      assert.equal(classifyProviderQuota({
        executable: "codex", exitCode: 1, providerEvents: [event],
      }), null, JSON.stringify(event).slice(0, 80))
    }
  })

  it("refuses a Codex error event that the run continued past", async () => {
    const envelope = JSON.parse((await sample("codex-usage-limit.txt")).trim())
    for (const trailing of [
      { type: "turn.completed" },
      { type: "item.completed", item: { type: "agent_message", text: "done" } },
      { type: "thread.started" },
    ]) {
      assert.equal(classifyProviderQuota({
        executable: "codex", exitCode: 1, providerEvents: [envelope, trailing],
      }), null, JSON.stringify(trailing))
    }
    // The same envelope as the event that ended the stream is proof.
    assert.ok(classifyProviderQuota({
      executable: "codex", exitCode: 1, providerEvents: [{ type: "thread.started" }, envelope],
    }))
  })

  it("refuses a wording the named executable never writes", async () => {
    assert.equal(classifyProviderQuota({
      executable: "codex", exitCode: 1,
      providerStderr: await sample("cursor-weekly-usage-limit.txt"),
      ...await providerChannel("cursor-weekly-usage-limit.txt"),
    }), null)
    assert.equal(classifyProviderQuota({
      executable: "agent", exitCode: 1, ...await providerChannel("codex-usage-limit.txt"),
      providerStderr: (await sample("codex-usage-limit.txt")).trim(),
    }), null)
    assert.equal(classifyProviderQuota({ executable: "claude", exitCode: 1, providerStderr: "Not logged in · Please run /login" }), null)
  })

  it("quotes a line, not a sentence, and names a sample and a source", async () => {
    // A quota wording inside a reviewer's prose line is not a terminal error.
    assert.equal(classifyProviderQuota({
      executable: "agent", exitCode: 1,
      providerStderr: "the run said ActionRequiredError: Weekly usage limit reached. so I stopped",
    }), null)
    for (const executable of ["codex", "agent", "cursor-agent"]) {
      const signatures = providerQuotaSignatures(executable)
      assert.ok(signatures.length > 0, executable)
      for (const signature of signatures) {
        assert.ok(Object.values(PROVIDER_QUOTA_CHANNELS).includes(signature.channel), signature.channel)
        assert.ok(signature.source, "every signature names where its wording came from")
        await fs.access(path.join(SAMPLES, signature.sample))
      }
    }
    assert.deepEqual(providerQuotaSignatures("gemini"), [])
  })
})

// The installed codex-cli 0.162.1 ends a quota-stopped run with a message and
// nothing else: the last event of the `--json` stream is `turn.failed`, and
// its error object carries no `codex_error_info` field. See
// codex-rs/exec/src/exec_events.rs (ThreadErrorEvent holds only `message`)
// and codex-rs/exec/src/event_processor_with_jsonl_output.rs
// (TurnStatus::Failed), both at rust-v0.162.1. Matching the error code alone
// left the installed CLI unable to prove its own outage, so no run of it
// could ever authorize the fallback. The message is still read on the
// provider's own channel, in a terminal event an agent inside the run cannot
// write.
describe("a Codex quota error that carries no error code", () => {
  const terminalEvent = async () => JSON.parse((await sample("codex-turn-failed-usage-limit.txt")).trim())

  it("accepts the terminal turn.failed event the installed CLI writes", async () => {
    const quota = classifyProviderQuota({
      executable: "codex",
      exitCode: 1,
      ...await providerChannel("codex-turn-failed-usage-limit.txt"),
    })
    assert.ok(quota, "the installed CLI must be able to prove its own outage")
    assert.equal(quota.kind, "quota")
    assert.equal(quota.channel, PROVIDER_QUOTA_CHANNELS.EVENTS)
    assert.equal(quota.sample, "codex-turn-failed-usage-limit.txt")
    assert.match(quota.excerpt, /^You[’']ve hit your usage limit/)
  })

  it("records it as reviewer-unavailable evidence", async () => {
    const evidence = await quotaEvidence("beta", "codex-turn-failed-usage-limit.txt")
    assert.equal(evidence.errorClass, "tool_unavailable")
    assert.equal(evidence.kind, "quota")
    assert.equal(evidence.executable, "codex")
    assert.match(evidence.signature.source, /rust-v0\.162\.1/)
    assert.match(evidence.excerpt, /hit your usage limit/)
  })

  it("refuses the same message from an agent item, a continued run, and a non-failing exit", async () => {
    const event = await terminalEvent()
    const { message } = event.error
    for (const [name, events] of [
      ["an agent message item", [{ type: "item.completed", item: { type: "agent_message", text: message } }]],
      ["a command transcript", [{ type: "item.completed", item: { type: "command_execution", aggregated_output: JSON.stringify(event) } }]],
      ["a streamed delta", [{ type: "agent_message_delta", delta: message }]],
      ["an event the run continued past", [event, { type: "turn.completed" }]],
    ]) {
      assert.equal(classifyProviderQuota({ executable: "codex", exitCode: 1, providerEvents: events }), null, name)
    }
    for (const [name, extra] of [
      ["a killed runner", { exitCode: null }],
      ["a timed-out dispatch", { exitCode: 1, timedOut: true }],
      ["a clean exit", { exitCode: 0 }],
      // This shape belongs to codex; the Cursor signatures read stderr only.
      ["another executable", { executable: "agent", exitCode: 1 }],
    ]) {
      assert.equal(classifyProviderQuota({ executable: "codex", providerEvents: [event], ...extra }), null, name)
    }
  })

  it("refuses a failed turn whose message is not the quota message", async () => {
    for (const message of [
      "stream disconnected before completion",
      "",
      "usage limit documentation is at https://chatgpt.com/settings/usage",
      "the reviewer said You’ve hit your usage limit, so it stopped",
    ]) {
      assert.equal(classifyProviderQuota({
        executable: "codex",
        exitCode: 1,
        providerEvents: [{ type: "turn.failed", error: { message } }],
      }), null, JSON.stringify(message))
    }
  })

  it("ships the message pattern only with the captured message it matches", async () => {
    const message = (await terminalEvent()).error.message
    const patterned = providerQuotaSignatures("codex").filter((signature) => signature.pattern)
    assert.equal(patterned.length, 1, "one sourced message signature")
    assert.match(message, patterned[0].pattern)
    await fs.access(path.join(SAMPLES, patterned[0].sample))
  })
})

describe("reviewer-unavailable evidence", () => {
  it("accepts the captured Codex and Cursor quota errors", async () => {
    const codex = await quotaEvidence("beta", "codex-usage-limit.txt")
    assert.equal(codex.errorClass, "tool_unavailable")
    assert.equal(codex.kind, "quota")
    assert.equal(codex.signature.sample, "codex-usage-limit.txt")
    assert.match(codex.signature.match, /codex_error_info=usage_limit_exceeded/)
    assert.match(codex.excerpt, /hit your usage limit/)

    const cursor = await quotaEvidence("gamma", "cursor-weekly-usage-limit.txt")
    assert.equal(cursor.executable, "agent")
    assert.match(cursor.signature.source, /2026\.12\.01-2cce722/)
    assert.match(cursor.excerpt, /^ActionRequiredError: Weekly usage limit reached/)

    const forum = await quotaEvidence("gamma", "cursor-usage-limit-forum.txt")
    assert.match(forum.signature.source, /forum\.cursor\.com/)
  })

  it("bounds the raw excerpt in characters and strips control bytes", async () => {
    const long = `${(await sample("cursor-weekly-usage-limit.txt")).trim()}${"x".repeat(900)}`
    const evidence = buildReviewerUnavailableEvidence({
      agent: "gamma", executable: "agent", exitCode: 1, providerStderr: `noise\n${long}`,
      source: EVIDENCE_SOURCE_RUNNER_EXIT,
    })
    assert.equal(evidence.ok, true, JSON.stringify(evidence))
    assert.ok(evidence.evidence.excerpt.length <= EXCERPT_MAX_CHARS + 1, String(evidence.evidence.excerpt.length))
    assert.ok(evidence.evidence.excerpt.endsWith("…"))
    assert.doesNotMatch(evidence.evidence.excerpt, /[ -]/)
  })

  for (const [name, input] of [
    ["a generic non-zero exit", { exitCode: 1, providerStderr: "Error: something went wrong" }],
    ["a network error", { exitCode: 1, providerStderr: "Error: socket hang up\nfetch failed" }],
    ["a killed runner", { exitCode: null, providerStderr: "ActionRequiredError: Weekly usage limit reached." }],
    ["a timed-out dispatch", { exitCode: 1, timedOut: true, providerStderr: "ActionRequiredError: Weekly usage limit reached." }],
    ["a quota line quoted inside a sentence", { exitCode: 1, providerStderr: "the run said ActionRequiredError: Weekly usage limit reached. so I stopped" }],
    ["a quota line on a clean exit", { exitCode: 0, providerStderr: "ActionRequiredError: Weekly usage limit reached." }],
  ]) {
    it(`refuses evidence from ${name}`, () => {
      const built = buildReviewerUnavailableEvidence({
        agent: "gamma", executable: "agent", source: EVIDENCE_SOURCE_RUNNER_EXIT, ...input,
      })
      assert.equal(built.ok, false, JSON.stringify(built))
      assert.equal(built.reason, "no-quota-signature")
    })
  }

  it("refuses a quota wording that the named executable never writes", async () => {
    const built = buildReviewerUnavailableEvidence({
      agent: "beta", executable: "codex", exitCode: 1,
      providerStderr: await sample("cursor-weekly-usage-limit.txt"), source: EVIDENCE_SOURCE_RUNNER_EXIT,
    })
    assert.equal(built.ok, false)
  })

  it("refuses prose an agent wrote, whatever it says", async () => {
    for (const source of ["agent-report", "handoff-summary", "", undefined]) {
      const built = buildReviewerUnavailableEvidence({
        agent: "gamma", executable: "agent", exitCode: 1,
        providerStderr: await sample("cursor-weekly-usage-limit.txt"), source,
      })
      assert.equal(built.ok, false, source)
      assert.equal(built.reason, "untrusted-source")
    }
  })
})

describe("local-review fallback authorization", () => {
  it("needs quota evidence from every configured reviewer, assigned peer first", async () => {
    const chain = resolveFallbackReviewerChain({
      lane: { owner: "alpha", reviewer: "beta" },
      config: { review: { reviewer_order: ["gamma", "alpha", "beta"] } },
    })
    assert.deepEqual(chain, ["beta", "gamma"])

    const evidence = await bothReviewersOutOfUsage()
    assert.equal(evaluateLocalReviewFallback({ reviewers: chain, evidence }).ok, true)

    const one = evaluateLocalReviewFallback({ reviewers: chain, evidence: [evidence[0]] })
    assert.equal(one.ok, false)
    assert.equal(one.reason, "missing-quota-evidence")
    assert.deepEqual(one.missing, ["gamma"])
    assert.equal(evaluateLocalReviewFallback({ reviewers: [], evidence }).ok, false)
  })

  // A deployment that never wrote `[review].reviewer_order` is the common
  // one, and it must not turn the assigned peer's lone quota error into an
  // outage. Without the order, the chain is every configured agent with a cli
  // runner that could review the lane; with no backup at all, the fallback is
  // refused rather than granted on one failure.
  it("derives the chain from the configured reviewers when no order is set", () => {
    const config = {
      agents: {
        active: ["claude", "codex-reviewer", "cursor-reviewer", "claude-reviewer"],
        runners: {
          claude: "claude -p", "codex-reviewer": "codex", "cursor-reviewer": "agent -p",
          "claude-reviewer": "claude -p",
        },
        labs: { "cursor-reviewer": "xai" },
      },
    }
    assert.deepEqual(
      resolveFallbackReviewerChain({ lane: { owner: "claude", reviewer: "codex-reviewer" }, config }),
      ["codex-reviewer", "cursor-reviewer", "claude-reviewer"],
    )
    // An explicit order still decides, and still comes after the peer.
    assert.deepEqual(
      resolveFallbackReviewerChain({
        lane: { owner: "claude", reviewer: "codex-reviewer" },
        config: { ...config, review: { reviewer_order: ["cursor-reviewer"] } },
      }),
      ["codex-reviewer", "cursor-reviewer"],
    )
    // A notify runner never runs, so it is no backup in a derived chain.
    assert.deepEqual(
      resolveFallbackReviewerChain({
        lane: { owner: "alpha", reviewer: "beta" },
        config: { agents: { active: ["alpha", "beta", "gamma"], runners: { alpha: "claude -p", beta: "codex", gamma: "notify" } } },
      }),
      ["beta"],
    )
  })

  it("refuses the fallback for a deployment with no configured backup", async () => {
    const evidence = await bothReviewersOutOfUsage()
    const lone = evaluateLocalReviewFallback({ reviewers: ["beta"], evidence })
    assert.equal(lone.ok, false, JSON.stringify(lone))
    assert.equal(lone.reason, FALLBACK_REFUSALS.NO_BACKUP)
    assert.deepEqual(lone.missing, [])
    // Two reviewers with proof from both is still the authorized case.
    assert.equal(evaluateLocalReviewFallback({ reviewers: ["beta", "gamma"], evidence }).ok, true)
  })

  it("treats an observation older than the window as no evidence", async () => {
    const stale = await bothReviewersOutOfUsage({ observedAt: new Date(Date.now() - 31 * 60_000).toISOString() })
    const verdict = evaluateLocalReviewFallback({ reviewers: ["beta", "gamma"], evidence: stale })
    assert.equal(verdict.ok, false)
    assert.equal(verdict.reason, "stale-quota-evidence")
  })

  it("reads the window from [review] and defaults to 30 minutes", () => {
    assert.equal(getLocalReviewFallbackWindowMs({}), FALLBACK_WINDOW_DEFAULT_MS)
    assert.equal(getLocalReviewFallbackWindowMs({ review: { local_review_fallback_window: "45m" } }), 45 * 60_000)
    assert.equal(getLocalReviewFallbackWindowMs({ review: { local_review_fallback_window: '"1h"  # note' } }), 60 * 60_000)
    assert.equal(getLocalReviewFallbackWindowMs({ review: { local_review_fallback_window: "soon" } }), FALLBACK_WINDOW_DEFAULT_MS)
  })

  it("expires with the window and is revoked by a reviewer that ran", () => {
    const now = Date.now()
    const activation = [{
      type: "local-review-fallback", laneId: "a",
      details: { activatedAt: new Date(now).toISOString(), windowMs: FALLBACK_WINDOW_DEFAULT_MS },
    }]
    assert.equal(fallbackCurrent(activation, { laneId: "a", now }), true)
    assert.equal(fallbackCurrent(activation, { laneId: "a", now: now + FALLBACK_WINDOW_DEFAULT_MS + 1 }), false)
    assert.equal(localReviewFallbackState(activation, { laneId: "a", now }).expiresInMs, FALLBACK_WINDOW_DEFAULT_MS)

    for (const event of [
      { type: "review-attempt", laneId: "a", details: { outcome: "failed" } },
      { type: "resolve", laneId: "a", after: { status: "ready-for-pr" } },
      { type: "request-changes", laneId: "a" },
      { type: "claim", laneId: "a" },
      { type: "watchdog-repair", laneId: "a" },
      // The entry the loop writes when a dispatched reviewer's provider
      // answered, which names the dispatch that ended the outage.
      { type: LOCAL_REVIEW_FALLBACK_REVOKED_EVENT, laneId: "a", details: { reason: "reviewer-ran" } },
    ]) {
      assert.equal(fallbackCurrent([...activation, event], { laneId: "a", now }), false, event.type)
    }
    // Another unavailable runner is not a successful dispatch.
    assert.equal(fallbackCurrent([...activation,
      { type: "review-attempt", laneId: "a", details: { outcome: "tool_unavailable" } }], { laneId: "a", now }), true)
    // Nothing carries over from an earlier claim.
    assert.equal(fallbackCurrent([{ type: "claim", laneId: "a" }, ...activation,
      { type: "claim", laneId: "a" }], { laneId: "a", now }), false)
  })

  // What the driver reads before it decides a candidate is already covered.
  // Three scopes, because the fallback stands in for one review of one claim:
  // the current claim, the live review attempt, and the window.
  it("counts only current observations of the live review attempt", async () => {
    const now = Date.now()
    const observation = (agent, at) => ({
      type: "reviewer-unavailable",
      laneId: "a",
      details: {
        agent, source: EVIDENCE_SOURCE_RUNNER_EXIT, errorClass: "tool_unavailable", kind: "quota",
        observedAt: new Date(at).toISOString(),
      },
    })
    const windowMs = FALLBACK_WINDOW_DEFAULT_MS
    const agents = (events, options) => currentClaimOutageEvidence(events, { laneId: "a", ...options })
      .map((item) => item.agent)

    const fresh = observation("beta", now - 60_000)
    const stale = observation("gamma", now - windowMs - 60_000)
    // Without a window, every observation of the claim counts, as before.
    assert.deepEqual(agents([fresh, stale]), ["beta", "gamma"])
    // With one, an expired observation is not current evidence and does not
    // stand in for the observation this attempt still owes.
    assert.deepEqual(agents([fresh, stale], { now, windowMs }), ["beta"])
    // A withdrawal clears the claim's observations.
    assert.deepEqual(agents([fresh, { type: "claim", laneId: "a" }, stale], { now, windowMs: 0 }), ["gamma"])
    // So does the end of a review attempt: a verdict, or a reviewer whose
    // provider answered.
    for (const ended of [
      { type: "resolve", laneId: "a", after: { status: "ready-for-pr" } },
      { type: "request-changes", laneId: "a" },
      { type: LOCAL_REVIEW_FALLBACK_REVOKED_EVENT, laneId: "a", details: { reason: "reviewer-ran" } },
    ]) {
      assert.deepEqual(agents([fresh, ended], { now, windowMs }), [], ended.type)
    }
    // Another lane's outage is never this lane's.
    assert.deepEqual(agents([{ ...fresh, laneId: "b" }], { now, windowMs }), [])
  })

  // The assigned peer can approve between its own runner's quota failure and
  // the backup's dispatch: the outage driver walks a chain, and each step
  // takes time. A backup started after that is reviewing a lane that is no
  // longer in review, and the loop's permission table would hand it the PR
  // phase it reads off the new status. Nothing may be prepared or started
  // once the lane has left `needs-review`, and the peer's verdict stands.
  it("starts no backup once the assigned peer has finished the review", async () => {
    await withRepo(async ({ repo, home }) => {
      await withBackupReviewer(repo)
      await handOff(repo, home)
      const config = await readProjectConfig(repo)
      const lane = await laneA(repo)
      const prepared = []

      const outage = await driveReviewerOutage(repo, config, {
        laneId: "a",
        lane,
        agent: "beta",
        executable: "codex",
        // The real terminal Codex quota envelope on the provider's own channel.
        result: { status: "failed", exitCode: 1, ...await providerChannel("codex-usage-limit.txt") },
        runners: {
          loopPrompt: "bth --lane a",
          permissionPhase: (state) => (state.status === "needs-review" ? "read" : "pr"),
          resolve: (candidate, options) => {
            prepared.push({ candidate, ...options })
            return { type: "cli", command: "/bin/echo", args: [], displayCommand: "echo" }
          },
          execute: async () => ({ status: "completed", exitCode: 0, stdout: "", stderr: "" }),
        },
        // The peer's real approval lands here, in the window the driver has
        // between recording the outage and dispatching the backup.
        reassign: async () => {
          await finishPeerReview(repo, home)
          return false
        },
        readLane: () => laneA(repo),
        serialize: (state) => JSON.stringify(state),
        beforeFingerprint: JSON.stringify(lane),
      })

      assert.deepEqual(prepared, [], `no backup runner may be prepared: ${JSON.stringify(prepared)}`)
      assert.equal(outage.activated, false)
      assert.equal(outage.verdict?.status, "ready-for-pr", "the peer's own verdict stands")
      assert.deepEqual((await readLaneEvents(repo, "a")).filter((event) => event.type === "local-review-fallback"), [],
        "a lane the peer approved needs no fallback")
      assert.equal((await laneA(repo)).status, "ready-for-pr")
      // The assigned peer's approval is the lane's, so the PR steps are open.
      await enforceLocalReview(repo, config, {
        lane: await laneA(repo), laneId: "a", stage: "Creating a PR", headSha: (await laneA(repo)).reviewHead,
      })
    })
  })

  // A backup reviews, whatever the lane snapshot says, so its runner is built
  // with the reviewer's own permissions and prompt rather than whatever phase
  // the lane's status happens to map to.
  it("builds a backup dispatch with the reviewer's permissions and prompt", async () => {
    await withRepo(async ({ repo, home }) => {
      await withBackupReviewer(repo)
      await handOff(repo, home)
      const config = await readProjectConfig(repo)
      const lane = await laneA(repo)
      const prepared = []

      const outage = await driveReviewerOutage(repo, config, {
        laneId: "a",
        lane,
        agent: "beta",
        executable: "codex",
        result: { status: "failed", exitCode: 1, ...await providerChannel("codex-usage-limit.txt") },
        runners: {
          loopPrompt: "bth --lane a",
          // A table that would hand a PR phase to anything but needs-review,
          // called with whatever snapshot the driver chooses.
          permissionPhase: (state) => (state.status === "needs-review" ? "read" : "pr"),
          resolve: (candidate, options) => {
            prepared.push({ candidate, ...options })
            // Named for the real executable, because a quota signature is
            // scoped to the provider whose exit it came from.
            return { type: "cli", command: "/opt/bin/agent", args: [], displayCommand: "agent" }
          },
          execute: async () => ({ status: "failed", exitCode: 1, ...await providerChannel("cursor-weekly-usage-limit.txt") }),
        },
        reassign: async () => true,
        readLane: () => laneA(repo),
        serialize: (state) => JSON.stringify(state),
        beforeFingerprint: JSON.stringify(lane),
      })

      assert.equal(prepared.length, 1, JSON.stringify(prepared))
      assert.equal(prepared[0].candidate, "gamma")
      assert.equal(prepared[0].permissionPhase, "read", "a backup gets the reviewer's read-only phase")
      assert.equal(prepared[0].peerReview, true, "a backup is a peer review")
      for (const line of REVIEWER_DISPATCH_POLICY_LINES) {
        const expected = line.startsWith("End this job") ? "btrain handoff resolve --lane a" : line
        assert.ok(prepared[0].prompt.includes(expected), `the backup prompt must carry: ${expected}\n${prepared[0].prompt}`)
      }
      // Both reviewers are out, so this round still ends in the fallback.
      assert.equal(outage.activated, true, JSON.stringify(outage))
    })
  })

  it("requires fresh outage observations after a backup returns a report", async () => {
    await withRepo(async ({ repo, home }) => {
      await withBackupReviewer(repo)
      await handOff(repo, home)
      const config = await readProjectConfig(repo)
      let lane = await laneA(repo)
      const tried = []
      const drive = (agent, executable, result, execute) => driveReviewerOutage(repo, config, {
        laneId: "a", lane, agent, executable, result,
        runners: {
          loopPrompt: "bth --lane a",
          permissionPhase: () => "read",
          resolve: (candidate) => {
            tried.push(candidate)
            return { type: "cli", command: candidate === "gamma" ? "agent" : "codex", reviewReport: true }
          },
          execute,
        },
        reassign: async ({ reviewer }) => {
          lane = { ...lane, reviewer }
          return true
        },
        readLane: async () => lane,
        serialize: JSON.stringify,
        beforeFingerprint: JSON.stringify(lane),
      })

      const first = await drive("beta", "codex",
        { status: "failed", exitCode: 1, ...await providerChannel("codex-usage-limit.txt") },
        async () => ({ status: "completed", exitCode: 0 }))
      assert.equal(first.reviewerRan?.agent, "gamma")
      const second = await drive("gamma", "agent",
        { status: "failed", exitCode: 1, ...await providerChannel("cursor-weekly-usage-limit.txt") },
        async () => ({ status: "completed", exitCode: 0 }))
      assert.deepEqual(tried, ["gamma", "beta"])
      assert.equal(second.activated, false)
    })
  })

  it("audits the reviewer outage and the activation in the lane event log", async () => {
    await withRepo(async ({ repo, home }) => {
      await withBackupReviewer(repo)
      const config = await readProjectConfig(repo)
      const evidence = await bothReviewersOutOfUsage()
      for (const item of evidence) {
        await recordReviewerUnavailable(repo, config, { laneId: "a", actor: "alpha", evidence: item })
      }
      const result = await activateLocalReviewFallback(repo, config, {
        lane: await laneA(repo), laneId: "a", actor: "alpha", evidence,
      })
      assert.equal(result.ok, true, JSON.stringify(result))

      const events = await readLaneEvents(repo, "a")
      const outages = events.filter((event) => event.type === "reviewer-unavailable")
      assert.deepEqual(outages.map((event) => event.details.agent), ["beta", "gamma"])
      for (const outage of outages) {
        assert.equal(outage.details.errorClass, "tool_unavailable")
        assert.equal(outage.details.source, "runner-exit")
        assert.ok(outage.details.signature.source, "the signature names where it came from")
        assert.ok(outage.details.excerpt.length > 0 && outage.details.excerpt.length <= 241)
        assert.ok(outage.details.observedAt)
      }
      const activation = events.filter((event) => event.type === "local-review-fallback")
      assert.equal(activation.length, 1)
      assert.deepEqual(activation[0].details.reviewers, ["beta", "gamma"])
      assert.equal(activation[0].details.windowMs, FALLBACK_WINDOW_DEFAULT_MS)
      assert.ok(activation[0].details.expiresAt > activation[0].details.activatedAt)
      assert.equal(fallbackCurrent(events, { laneId: "a" }), true)

      // One reviewer still has usage: no activation, and no audit entry.
      const partial = await activateLocalReviewFallback(repo, config, {
        lane: await laneA(repo), laneId: "a", actor: "alpha", evidence: [evidence[0]],
      })
      assert.equal(partial.ok, false)
      assert.equal((await readLaneEvents(repo, "a")).filter((event) => event.type === "local-review-fallback").length, 1)
      await assert.rejects(recordReviewerUnavailable(repo, config, {
        laneId: "a", actor: "alpha", evidence: { agent: "beta", source: "agent-report" },
      }), /observed runner exit/)
    })
  })
})

describe("a PR opened outside btrain", () => {
  it("finds an open PR on the lane branch and never clears it for merge", () => {
    const open = [{ number: 9, url: "https://github.com/o/r/pull/9", state: "OPEN", headRefName: "feat/gate" }]
    const finding = detectPrOpenedBeforeReview({ lane: { branch: "feat/gate" }, laneId: "a", events: [], openPrs: open })
    assert.equal(finding.audit, PR_OPENED_BEFORE_REVIEW)
    assert.equal(finding.prNumber, "9")
    assert.equal(finding.mergeClearance, false)
    assert.match(finding.warning, /no merge clearance/)
    assert.match(finding.warning, /--status needs-review/)

    // Another branch, a closed PR, and the lane's merge target are not findings.
    assert.equal(detectPrOpenedBeforeReview({ lane: { branch: "feat/other" }, laneId: "a", openPrs: open }), null)
    assert.equal(detectPrOpenedBeforeReview({
      lane: { branch: "feat/gate" }, laneId: "a",
      openPrs: [{ ...open[0], state: "CLOSED" }],
    }), null)
    assert.equal(detectPrOpenedBeforeReview({ lane: { base: "main" }, laneId: "a", openPrs: [{ ...open[0], headRefName: "main" }] }), null)
  })

  // A branch name is case-sensitive in git and on GitHub, and a fork can
  // carry a branch of the same name. Neither is the lane's own branch.
  it("matches the lane branch by repository and exact case", () => {
    const pr = {
      number: 9, url: "u", state: "OPEN", headRefName: "feat/gate",
      isCrossRepository: false, headRepositoryOwner: { login: "o" }, headRepository: { name: "r" },
    }
    const repo = { owner: "o", name: "r" }
    const find = (lane, openPrs) => detectPrOpenedBeforeReview({ lane, laneId: "a", events: [], openPrs, repo })
    assert.ok(find({ branch: "feat/gate" }, [pr]))
    // The head repository is compared only when the caller knows it; a read
    // that reports no head repository is the repository `gh` was asked about.
    assert.ok(detectPrOpenedBeforeReview({
      lane: { branch: "feat/gate" }, laneId: "a", events: [],
      openPrs: [{ number: 9, url: "u", state: "OPEN", headRefName: "feat/gate" }],
    }))
    assert.equal(find({ branch: "feat/Gate" }, [pr]), null, "another case is another branch")
    assert.equal(find({ branch: "feat/gate" }, [{ ...pr, headRefName: "Feat/Gate" }]), null)
    // A fork's branch of the same name is not the lane's branch.
    assert.equal(find({ branch: "feat/gate" }, [{ ...pr, isCrossRepository: true }]), null)
    assert.equal(find({ branch: "feat/gate" }, [{
      ...pr, headRepositoryOwner: { login: "fork-owner" },
    }]), null)
    assert.equal(find({ branch: "feat/gate" }, [{ ...pr, headRepository: { name: "other" } }]), null)
  })

  // A lane that pushes to its own fork opens a cross-repository PR, and that
  // PR is the lane's. The head repository the lane pushes to is a separate
  // question from the repository the PR targets, so the caller passes both.
  it("matches a cross-repository PR whose head is the lane's own push destination", () => {
    const pr = {
      number: 9, url: "u", state: "OPEN", headRefName: "feat/gate", isCrossRepository: true,
      headRepositoryOwner: { login: "fork-owner" }, headRepository: { name: "r" },
    }
    const repo = { owner: "o", name: "r", head: { owner: "fork-owner", name: "r" } }
    const find = (openPrs, extra = {}) => detectPrOpenedBeforeReview({
      lane: { branch: "feat/gate" }, laneId: "a", events: [], openPrs, repo, ...extra,
    })
    const finding = find([pr])
    assert.ok(finding, "the lane's own fork head is the lane's PR")
    assert.equal(finding.prNumber, "9")
    assert.equal(finding.mergeClearance, false)

    // Another fork, the same name in the wrong repository, and a head
    // repository GitHub did not report are all still rejected.
    assert.equal(find([{ ...pr, headRepositoryOwner: { login: "someone-else" } }]), null)
    assert.equal(find([{ ...pr, headRepository: { name: "other" } }]), null)
    assert.equal(find([{ ...pr, headRepositoryOwner: undefined, headRepository: undefined }]), null)
    // With no known push destination, a cross-repository PR stays rejected.
    assert.equal(detectPrOpenedBeforeReview({
      lane: { branch: "feat/gate" }, laneId: "a", events: [], openPrs: [pr], repo: { owner: "o", name: "r" },
    }), null)
  })

  // An open PR that nobody linked, whose head commit is the commit the peer
  // approved, is not "opened before review": it is reviewed and unlinked.
  it("does not audit an unlinked PR whose head is the peer-approved commit", () => {
    const head = "a".repeat(40)
    const lane = { branch: "feat/gate", owner: "alpha", reviewer: "beta", reviewHead: head }
    const approved = [{
      type: "resolve", laneId: "a", actor: "beta",
      before: { status: "needs-review", owner: "alpha", reviewer: "beta" },
      after: { status: "ready-for-pr" },
      details: { localReviewApproved: true },
    }]
    const openPrs = [{ number: 9, url: "u", state: "OPEN", headRefName: "feat/gate", headRefOid: head }]
    assert.equal(detectPrOpenedBeforeReview({ lane, laneId: "a", events: approved, openPrs }), null)
    // Another commit on the same branch is a finding again, and so is an
    // approved lane whose PR head GitHub did not report.
    assert.ok(detectPrOpenedBeforeReview({
      lane, laneId: "a", events: approved, openPrs: [{ ...openPrs[0], headRefOid: "b".repeat(40) }],
    }))
    assert.ok(detectPrOpenedBeforeReview({
      lane, laneId: "a", events: approved, openPrs: [{ ...openPrs[0], headRefOid: undefined }],
    }))
    // With no peer approval the head match alone authorizes nothing.
    assert.ok(detectPrOpenedBeforeReview({ lane, laneId: "a", events: [], openPrs }))
  })

  it("does not audit a linked PR that a current fallback authorized", () => {
    const now = Date.now()
    const openPrs = [{ number: 9, url: "u", state: "OPEN", headRefName: "feat/gate" }]
    const lane = { branch: "feat/gate", prNumber: "9" }
    const activation = [{
      type: "local-review-fallback", laneId: "a",
      details: { activatedAt: new Date(now).toISOString(), windowMs: FALLBACK_WINDOW_DEFAULT_MS },
    }]
    assert.equal(detectPrOpenedBeforeReview({ lane, laneId: "a", events: activation, openPrs, now }), null)
    // An unlinked PR is still a finding, fallback or not.
    assert.ok(detectPrOpenedBeforeReview({
      lane: { branch: "feat/gate" }, laneId: "a", events: activation, openPrs, now,
    }))
    // Once the fallback expires the linked PR is audited again.
    const finding = detectPrOpenedBeforeReview({
      lane, laneId: "a", events: activation, openPrs, now: now + FALLBACK_WINDOW_DEFAULT_MS + 1,
    })
    assert.equal(finding.audit, PR_OPENED_BEFORE_REVIEW)
    assert.equal(finding.mergeClearance, false)
  })

  it("reads the open PRs of the lane branch through gh", async () => {
    await withRepo(async ({ repo, headA, baseSha }) => {
      await withGitHub(repo, headA, baseSha, async ({ setOpenPrs, prListArgs }) => {
        await setOpenPrs([{ number: 9, url: "u", state: "OPEN", headRefName: "feat/gate" }])
        const list = await listOpenPrsForBranch(repo, "feat/gate")
        assert.equal(list.length, 1)
        assert.equal(list[0].headRefName, "feat/gate")
        // The read must ask for the head repository too: the detector needs it
        // to tell the lane's branch from a fork branch of the same name.
        const args = await prListArgs()
        for (const field of ["headRefName", "isCrossRepository", "headRepositoryOwner", "headRepository"]) {
          assert.match(args, new RegExp(field), `gh pr list must request ${field}: ${args}`)
        }
        assert.deepEqual(await listOpenPrsForBranch(repo, ""), [])
      })
      // No gh on PATH: the read reports nothing instead of failing the command.
      assert.deepEqual(await listOpenPrsForBranch(repo, "feat/gate"), [])
    })
  })

  it("records the audit entry with no merge clearance", async () => {
    await withRepo(async ({ repo }) => {
      const finding = detectPrOpenedBeforeReview({
        lane: { branch: "feat/gate" }, laneId: "a", events: [],
        openPrs: [{ number: 9, url: "u", state: "OPEN", headRefName: "feat/gate" }],
      })
      await recordPrOpenedBeforeReview(repo, await readProjectConfig(repo), { laneId: "a", actor: "alpha", finding })
      const [event] = (await readLaneEvents(repo, "a")).filter((item) => item.type === PR_OPENED_BEFORE_REVIEW)
      assert.equal(event.details.prNumber, "9")
      assert.equal(event.details.mergeClearance, false)
      assert.equal(event.details.peerApproved, false)
    })
  })
})

// These tests describe the behavior the user asked for. The commands that
// must change live in core.mjs and cli.mjs, which lane d holds, so every test
// in this block fails until that integration lands. Each one states what it
// waits for.
describe("pending integration: early PR links, detection, and the fallback", () => {
  it("refuses --pr at claim time before local approval", async () => {
    await withRepo(async ({ repo, home }) => {
      const result = await btrain(["handoff", "claim", "--lane", "b", "--task", "link first",
        "--owner", "alpha", "--reviewer", "beta", "--files", "src/b/", "--pr", "7"], { cwd: repo, home })
      assert.equal(result.code, 1, `claim --pr must be refused: ${result.stdout}\n${result.stderr}`)
      assert.match(`${result.stdout}\n${result.stderr}`, /Local peer review must finish before linking a PR/)
    })
  })

  it("refuses a metadata-only --pr link before local approval and allows it after", async () => {
    await withRepo(async ({ repo, home }) => {
      const early = await btrain(["handoff", "update", "--lane", "a", "--pr", "7"], { cwd: repo, home })
      assert.equal(early.code, 1, `a metadata-only link must be refused: ${early.stdout}\n${early.stderr}`)
      assert.match(`${early.stdout}\n${early.stderr}`, /Local peer review must finish before linking a PR/)
      assert.equal((await laneA(repo)).prNumber || "", "")

      await handOff(repo, home)
      await finishPeerReview(repo, home)
      const allowed = await btrain(["handoff", "update", "--lane", "a", "--pr", "7"], { cwd: repo, home })
      assert.equal(allowed.code, 0, allowed.stderr)
    })
  })

  for (const command of [["handoff", "--lane", "a"], ["status"], ["doctor"]]) {
    it(`warns on btrain ${command[0]} about a PR opened before review`, async () => {
      await withRepo(async ({ repo, home, headA, baseSha }) => {
        await withGitHub(repo, headA, baseSha, async ({ setOpenPrs }) => {
          await setOpenPrs([{ number: 9, url: "https://github.com/o/r/pull/9", state: "OPEN", headRefName: "feat/gate" }])
          const result = await btrain(command, { cwd: repo, home })
          assert.match(`${result.stdout}\n${result.stderr}`, /pr-opened-before-review|no merge clearance/,
            `${command.join(" ")} must report the PR: ${result.stdout}\n${result.stderr}`)
          // An agent runs these commands repeatedly. The warning repeats; the
          // audit entry does not.
          const again = await btrain(command, { cwd: repo, home })
          assert.match(`${again.stdout}\n${again.stderr}`, /pr-opened-before-review|no merge clearance/)
        })
        const events = await readLaneEvents(repo, "a")
        const audited = events.filter((event) => event.type === PR_OPENED_BEFORE_REVIEW)
        assert.equal(audited.length, 1, `the finding is audited once: ${JSON.stringify(audited)}`)
      })
    })
  }

  // The lane pushes to its own fork, so the PR someone opened by hand is
  // cross-repository. `gh pr list` is still asked about the PR target; the
  // head is matched against where this branch pushes.
  // A PR opened by hand changes nothing in the lane record, so the lane's
  // state hash does not move and `--since` says "unchanged". The finding is
  // still new information, and an agent that only ever runs `--since` and the
  // mutating commands would never see it: those printed the lane without the
  // probe at all. Every command that displays lane state reports it.
  it("reports an audit on --since and on each mutating command's output", async () => {
    await withRepo(async ({ repo, home, headA, baseSha }) => {
      await handOff(repo, home)
      const hash = (await checkHandoff(repo, { laneId: "a" })).stateHash
      assert.ok(hash, "the lane must have a state hash")

      await withGitHub(repo, headA, baseSha, async ({ setOpenPrs }) => {
        // Before the PR exists, the compact short-circuit is unchanged: two
        // lines and nothing from the publisher or the probe.
        const quiet = await btrain(["handoff", "--lane", "a", "--since", hash], { cwd: repo, home })
        assert.equal(quiet.code, 0, quiet.stderr)
        const quietLines = quiet.stdout.split("\n").map((line) => line.trim()).filter(Boolean)
        assert.equal(quietLines[0], "unchanged")
        assert.equal(quietLines[1], `state hash: ${hash}`)
        assert.ok(quietLines.length <= 3, `the fast path must stay compact: ${JSON.stringify(quietLines)}`)

        await setOpenPrs([{
          number: 9, url: "https://github.com/o/r/pull/9", state: "OPEN", headRefName: "feat/gate",
        }])
        // The lane record has not moved, so the hash still matches.
        assert.equal((await checkHandoff(repo, { laneId: "a" })).stateHash, hash)

        const since = await btrain(["handoff", "--lane", "a", "--since", hash], { cwd: repo, home })
        assert.equal(since.code, 0, since.stderr)
        assert.match(since.stdout, /^unchanged$/m, "the hash answer is still given")
        assert.match(since.stdout, /pr-opened-before-review/, `--since suppressed the audit: ${since.stdout}`)

        // Each mutating subcommand prints the lane, so each one reports it.
        const update = await btrain(["handoff", "update", "--lane", "a", "--next", "keep going"], { cwd: repo, home })
        assert.equal(update.code, 0, update.stderr)
        assert.match(update.stdout, /pr-opened-before-review/, `handoff update suppressed the audit: ${update.stdout}`)

        assert.equal((await btrain(["handoff", "--lane", "a"], { cwd: repo, home, agent: "beta" })).code, 0)
        const changes = await btrain([
          "handoff", "request-changes", "--lane", "a", "--summary", "needs a test", "--reason-code", "spec-mismatch",
        ], { cwd: repo, home, agent: "beta" })
        assert.equal(changes.code, 0, changes.stderr)
        assert.match(changes.stdout, /pr-opened-before-review/, `request-changes suppressed the audit: ${changes.stdout}`)

        await handOff(repo, home)
        assert.equal((await btrain(["handoff", "--lane", "a"], { cwd: repo, home, agent: "beta" })).code, 0)
        const resolve = await btrain(["handoff", "resolve", "--lane", "a", "--summary", "Peer checks passed"], { cwd: repo, home, agent: "beta" })
        assert.equal(resolve.code, 0, resolve.stderr)
        assert.match(resolve.stdout, /pr-opened-before-review/, `handoff resolve suppressed the audit: ${resolve.stdout}`)
      })
    })
  })

  // A live fallback is the other thing a lane carries that its record does
  // not: `--since` must not hide it either.
  it("reports an active fallback on --since", async () => {
    await withRepo(async ({ repo, home }) => {
      await withBackupReviewer(repo)
      await handOff(repo, home)
      const config = await readProjectConfig(repo)
      const activation = await activateLocalReviewFallback(repo, config, {
        lane: await laneA(repo), laneId: "a", actor: "alpha", evidence: await bothReviewersOutOfUsage(),
      })
      assert.equal(activation.ok, true, JSON.stringify(activation))
      const hash = (await checkHandoff(repo, { laneId: "a" })).stateHash

      const since = await btrain(["handoff", "--lane", "a", "--since", hash], { cwd: repo, home })
      assert.equal(since.code, 0, since.stderr)
      assert.match(since.stdout, /^unchanged$/m)
      assert.match(since.stdout, /Local-review fallback active/, since.stdout)
    })
  })

  it("warns about a PR opened on the lane's own fork", async () => {
    await withRepo(async ({ repo, home, headA, baseSha }) => {
      await git(repo, "remote", "add", "upstream", "https://github.com/o/r.git")
      await git(repo, "remote", "set-url", "--push", "origin", "https://github.com/fork-owner/r.git")
      await git(repo, "config", "branch.feat/gate.pushRemote", "origin")
      const forkPr = {
        number: 9, url: "https://github.com/o/r/pull/9", state: "OPEN", headRefName: "feat/gate",
        isCrossRepository: true, headRepositoryOwner: { login: "fork-owner" }, headRepository: { name: "r" },
      }
      await withGitHub(repo, headA, baseSha, async ({ setOpenPrs, prListArgs }) => {
        await setOpenPrs([forkPr])
        const result = await btrain(["handoff", "--lane", "a"], { cwd: repo, home })
        const output = `${result.stdout}\n${result.stderr}`
        assert.match(output, /pr-opened-before-review|no merge clearance/, output)
        assert.match(await prListArgs(), /o\/r/, "the PRs are still listed on the PR target")
      })
      const audited = (await readLaneEvents(repo, "a")).filter((event) => event.type === PR_OPENED_BEFORE_REVIEW)
      assert.equal(audited.length, 1, `the fork PR is audited once: ${JSON.stringify(audited)}`)
      assert.equal(audited[0].details.prNumber, "9")
      assert.equal(audited[0].details.mergeClearance, false)
    })
  })

  it("ignores a PR opened on an unrelated fork", async () => {
    await withRepo(async ({ repo, home, headA, baseSha }) => {
      await git(repo, "remote", "set-url", "--push", "origin", "https://github.com/fork-owner/r.git")
      await git(repo, "config", "branch.feat/gate.pushRemote", "origin")
      await withGitHub(repo, headA, baseSha, async ({ setOpenPrs }) => {
        await setOpenPrs([{
          number: 11, url: "https://github.com/o/r/pull/11", state: "OPEN", headRefName: "feat/gate",
          isCrossRepository: true, headRepositoryOwner: { login: "someone-else" }, headRepository: { name: "r" },
        }])
        const result = await btrain(["handoff", "--lane", "a"], { cwd: repo, home })
        const output = `${result.stdout}\n${result.stderr}`
        assert.doesNotMatch(output, /pr-opened-before-review/, output)
      })
      assert.deepEqual((await readLaneEvents(repo, "a")).filter((event) => event.type === PR_OPENED_BEFORE_REVIEW), [])
    })
  })

  it("lets a current fallback authorize PR creation and bot requests", async () => {
    await withRepo(async ({ repo, home, headA, baseSha }) => {
      await withBackupReviewer(repo)
      await handOff(repo, home)
      const config = await readProjectConfig(repo)
      const activation = await activateLocalReviewFallback(repo, config, {
        lane: await laneA(repo), laneId: "a", actor: "alpha", evidence: await bothReviewersOutOfUsage(),
      })
      assert.equal(activation.ok, true, JSON.stringify(activation))
      const ready = await btrain(["handoff", "update", "--lane", "a", "--status", "ready-for-pr"], { cwd: repo, home })
      assert.equal(ready.code, 0, ready.stderr)
      await withGitHub(repo, headA, baseSha, async () => {
        const created = await runPrCreate(repo, { lane: "a", actor: "alpha", bots: "all" })
        assert.equal(created.number, "7")
        await request(repo)
        await poll(repo, { apply: false })
      })
      // Every step the fallback authorized is audited, with the window it
      // stood on, so a reader can tell which PR steps ran without a peer.
      const used = (await readLaneEvents(repo, "a")).filter((event) => event.type === "local-review-fallback-used")
      assert.ok(used.length >= 2, `expected an audit entry per step: ${JSON.stringify(used)}`)
      for (const event of used) {
        assert.ok(event.details.stage, "the entry names the step it authorized")
        assert.deepEqual(event.details.reviewers, ["beta", "gamma"])
        assert.ok(event.details.expiresAt > event.details.activatedAt)
      }
      assert.ok(used.some((event) => /creat/i.test(event.details.stage)), JSON.stringify(used.map((event) => event.details.stage)))
    })
  })

  // The whole cycle, from the two providers' own quota errors to the head the
  // bots sent back.
  //
  // GitHub feedback ends the cycle the fallback authorized, and btrain records
  // it as a status snapshot: `btrain pr poll --apply` writes an `update` event
  // with `details.transitionEvent` "pr-poll" and `after.status`
  // "changes-requested", never the handoff `request-changes` event. A fold
  // that reads only event types therefore keeps the old activation and the old
  // observations, and the owner can commit a fix, return the lane straight to
  // pr-review, and have the previous cycle's outage authorize the bots on a
  // head no reviewer ever saw.
  async function fallbackFromObservedOutage(repo, home) {
    await withBackupReviewer(repo)
    await handOff(repo, home)
    // The lane log carries the evidence, as it does in the live loop: each
    // reviewer's own runner exit, recorded before the activation reads it.
    for (const evidence of await bothReviewersOutOfUsage()) {
      await recordReviewerUnavailable(repo, await readProjectConfig(repo), { laneId: "a", actor: evidence.agent, evidence })
    }
    const activation = await activateLocalReviewFallback(repo, await readProjectConfig(repo), {
      lane: await laneA(repo),
      laneId: "a",
      actor: "alpha",
      evidence: currentClaimOutageEvidence(await readLaneEvents(repo, "a"), { laneId: "a" }),
    })
    assert.equal(activation.ok, true, JSON.stringify(activation))
    const ready = await btrain(["handoff", "update", "--lane", "a", "--status", "ready-for-pr"], { cwd: repo, home })
    assert.equal(ready.code, 0, `${ready.stdout}\n${ready.stderr}`)
  }

  it("revokes the fallback and its outage evidence when bot feedback requests changes", async () => {
    await withRepo(async ({ repo, home, headA, baseSha }) => {
      await fallbackFromObservedOutage(repo, home)
      await withGitHub(repo, headA, baseSha, async ({ setReview, setHead, posts }) => {
        assert.equal((await runPrCreate(repo, { lane: "a", actor: "alpha", bots: "none" })).number, "7")
        await setReview("CHANGES_REQUESTED")
        await poll(repo, { apply: true })
        assert.equal((await laneA(repo)).status, "changes-requested")

        // Nothing of the cycle survives: no activation, and no observation
        // that could authorize the next one.
        const events = await readLaneEvents(repo, "a")
        assert.equal(localReviewFallbackState(events, { laneId: "a" }), null)
        assert.deepEqual(currentClaimOutageEvidence(events, { laneId: "a" }), [])

        // The fix. The lane legitimately keeps its linked PR and its
        // `pr-review-feedback` reason, so the owner's direct return to
        // pr-review (spec 015 row 12) stays allowed — it is the bot request
        // and the clearance that the withdrawn fallback must now refuse.
        const headB = await commit(repo, "export const feature = 2\n")
        await setHead(headB)
        const returned = await btrain(["handoff", "update", "--lane", "a", "--status", "pr-review"], { cwd: repo, home })
        assert.equal(returned.code, 0, `${returned.stdout}\n${returned.stderr}`)
        assert.equal((await laneA(repo)).status, "pr-review")

        await assert.rejects(request(repo), noPeerReview)
        assert.equal(await posts(), "")
        await setReview("APPROVED", headB)
        await assert.rejects(poll(repo, { apply: true }), noPeerReview)
        assert.equal((await laneA(repo)).status, "pr-review")

        // Fresh local authorization is the only way on.
        await handOff(repo, home)
        await finishPeerReview(repo, home)
        await linkApprovedPr(repo, home)
        await request(repo)
        assert.match(await posts(), /@codex review/)
      })
    })
  })

  // The boundary of the same fold: a status snapshot withdraws the fallback
  // when the lane leaves local review and the PR flow. needs-review *is* the
  // review the fallback stands in for (LaneLock OutageOnlyWhileAuthorized), so
  // an ordinary metadata update there keeps both the activation and the
  // observations it stands on.
  it("keeps the fallback through a metadata-only update at needs-review", async () => {
    await withRepo(async ({ repo, home }) => {
      await withBackupReviewer(repo)
      await handOff(repo, home)
      for (const evidence of await bothReviewersOutOfUsage()) {
        await recordReviewerUnavailable(repo, await readProjectConfig(repo), { laneId: "a", actor: evidence.agent, evidence })
      }
      assert.equal((await activateLocalReviewFallback(repo, await readProjectConfig(repo), {
        lane: await laneA(repo), laneId: "a", actor: "alpha", evidence: await bothReviewersOutOfUsage(),
      })).ok, true)

      const update = await btrain(["handoff", "update", "--lane", "a", "--next", "waiting on a reviewer"], { cwd: repo, home })
      assert.equal(update.code, 0, `${update.stdout}\n${update.stderr}`)
      assert.equal((await laneA(repo)).status, "needs-review")

      const events = await readLaneEvents(repo, "a")
      assert.ok(localReviewFallbackState(events, { laneId: "a" }), "a needs-review snapshot is not a withdrawal")
      assert.equal(currentClaimOutageEvidence(events, { laneId: "a" }).length, 2)
      const ready = await btrain(["handoff", "update", "--lane", "a", "--status", "ready-for-pr"], { cwd: repo, home })
      assert.equal(ready.code, 0, `${ready.stdout}\n${ready.stderr}`)
    })
  })

  // The fallback replaces the *local* review. The GitHub bots still clear the
  // actual remote head, so a head they never reviewed carries no clearance,
  // fallback or not.
  it("still needs bot review of the new head while the fallback is active", async () => {
    await withRepo(async ({ repo, home, headA, baseSha }) => {
      await withBackupReviewer(repo)
      await handOff(repo, home)
      assert.equal((await activateLocalReviewFallback(repo, await readProjectConfig(repo), {
        lane: await laneA(repo), laneId: "a", actor: "alpha", evidence: await bothReviewersOutOfUsage(),
      })).ok, true)
      const ready = await btrain(["handoff", "update", "--lane", "a", "--status", "ready-for-pr"], { cwd: repo, home })
      assert.equal(ready.code, 0, ready.stderr)

      await withGitHub(repo, headA, baseSha, async ({ setReview, setHead }) => {
        await runPrCreate(repo, { lane: "a", actor: "alpha", bots: "none" })
        await setReview("APPROVED")
        await poll(repo, { apply: true })
        assert.equal((await laneA(repo)).status, "ready-to-merge")

        // A new head with the same approvals: the bots approved the old
        // commit, so the new one has no clearance and the lane falls back to
        // waiting on the bots.
        const headB = await commit(repo, "export const feature = 2\n")
        await setHead(headB)
        const stale = await poll(repo, { apply: true })
        assert.notEqual(stale.overall, "ready-to-merge")
        assert.equal((await laneA(repo)).status, "pr-review")

        // The bots review the new head: clearance returns, and the fallback
        // never had to be renewed for it.
        await setReview("APPROVED", headB)
        const fresh = await poll(repo, { apply: true })
        assert.equal(fresh.overall, "ready-to-merge")
        assert.equal((await laneA(repo)).status, "ready-to-merge")
      })
    })
  })

  it("stops authorizing PR steps once the fallback expires", async () => {
    await withRepo(async ({ repo, home, headA, baseSha }) => {
      await withBackupReviewer(repo)
      await handOff(repo, home)
      const config = await readProjectConfig(repo)
      assert.equal((await activateLocalReviewFallback(repo, config, {
        lane: await laneA(repo), laneId: "a", actor: "alpha", evidence: await bothReviewersOutOfUsage(),
      })).ok, true)
      const ready = await btrain(["handoff", "update", "--lane", "a", "--status", "ready-for-pr"], { cwd: repo, home })
      assert.equal(ready.code, 0, ready.stderr)
      await withGitHub(repo, headA, baseSha, async ({ posts }) => {
        // Inside the window the fallback authorizes creation and the request.
        await runPrCreate(repo, { lane: "a", actor: "alpha", bots: "none" })
        await request(repo)
        assert.match(await posts(), /@codex review/)

        // Age the activation past its window: the authorization is gone.
        const log = path.join(getRepoPaths(repo).eventsDir, "lane-a.jsonl")
        const write = (events) => fs.writeFile(log, `${events.map((event) => JSON.stringify(event)).join("\n")}\n`)
        const fresh = await readLaneEvents(repo, "a")
        const reactivate = (activatedAt) => fresh.map((event) => (
          event.type === "local-review-fallback"
            ? { ...event, details: { ...event.details, activatedAt } }
            : event
        ))
        await write(reactivate(new Date(Date.now() - 31 * 60_000).toISOString()))
        await assert.rejects(request(repo), noPeerReview)

        // Start again from valid, unexpired evidence, so what the next
        // assertion proves is the revocation and not the stale window.
        await write(reactivate(new Date().toISOString()))
        await request(repo)

        // A reviewer that ran revokes it too, even inside the window.
        await write([...reactivate(new Date().toISOString()),
          { type: "review-attempt", laneId: "a", details: { outcome: "failed" } }])
        await assert.rejects(request(repo), noPeerReview)
      })
    })
  })
})

async function grantLocalReview(repo, home, lane = "a") {
  const result = await btrain(["override", "grant", "--action", "local-review", "--lane", lane,
    "--requested-by", "alpha", "--confirmed-by", "human", "--reason", "Reviewer unavailable for this cycle"], { cwd: repo, home })
  assert.equal(result.code, 0, result.stderr)
}

async function gate(repo) {
  return enforceLocalReview(repo, await readProjectConfig(repo), {
    lane: await laneA(repo), laneId: "a", stage: "Requesting bot review", headSha: await git(repo, "rev-parse", "HEAD"),
  })
}

async function setFixtureStatus(repo, home, status) {
  if (status === "needs-review") return handOff(repo, home)
  // A PR-flow fixture needs a linked PR and a designated transition behind it,
  // and neither the link gate nor the retired L4 slice will produce one for an
  // unapproved lane. It is seeded instead, so these fixtures still start where
  // they always did.
  if (["ready-for-pr", "pr-review", "ready-to-merge"].includes(status)) {
    return seedLaneSnapshot(repo, { status, ...(status === "ready-for-pr" ? {} : { prNumber: "7" }) })
  }
  const result = await btrain(status === "resolved"
    ? ["handoff", "resolve", "--lane", "a", "--final", "--summary", "Abandoned work"]
    : ["handoff", "update", "--lane", "a", "--status", status,
      ...(["changes-requested", "repair-needed"].includes(status) ? ["--reason-code", status === "repair-needed" ? "state-conflict" : "regression-risk"] : [])], { cwd: repo, home })
  assert.equal(result.code, 0, result.stderr)
}
