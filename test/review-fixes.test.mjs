import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"
import { promisify } from "node:util"
import { fileURLToPath } from "node:url"
import { withoutLaneScope } from "./helpers/runner-scope.mjs"

const exec = promisify(execFile)
const cli = fileURLToPath(new URL("../src/brain_train/cli.mjs", import.meta.url))

async function fixture(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "btrain-fixes-")))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const cwd = path.join(root, "repo")
  await fs.mkdir(cwd)
  const run = (cmd, args, agent = "codex", env = {}) => exec(cmd, args, {
    cwd, env: { ...withoutLaneScope(), BRAIN_TRAIN_HOME: path.join(root, "home"), BTRAIN_AGENT: agent, ...env },
  })
  const git = (args, agent, env) => run("git", args, agent, env)
  const btrain = (args, agent) => run(process.execPath, [cli, ...args], agent)
  await git(["init", "-q", "-b", "main"])
  await git(["config", "user.name", "Test"])
  await git(["config", "user.email", "test@example.com"])
  await btrain(["init", cwd, "--hooks", "--tracked", "--core-only", "--agent", "codex", "--agent", "claude"])
  return { cwd, git, btrain }
}

test("managed hooks install the trailer, report its loss and preserve a custom commit-msg hook", async t => {
  const { cwd, git, btrain } = await fixture(t)
  const hook = path.join(cwd, ".git", "hooks", "commit-msg")
  await git(["commit", "--allow-empty", "-m", "Initial"], "peer")
  assert.match((await git(["log", "-1", "--format=%B"])).stdout, /^Btrain-Agent: peer$/m)
  await fs.unlink(hook)
  const result = await btrain(["doctor", "--repo", cwd])
  assert.match(result.stdout, /commit-msg.*missing/i)
  const custom = "#!/bin/sh\nexit 0\n"
  await fs.writeFile(hook, custom, { mode: 0o755 })
  await btrain(["hooks", "--repo", cwd])
  assert.equal(await fs.readFile(hook, "utf8"), custom)
})

async function rangeFixture(t) {
  const { cwd, git } = await fixture(t)
  await fs.mkdir(path.join(cwd, "src"))
  await fs.mkdir(path.join(cwd, "test"))
  const commit = async (file, content, agent = "peer") => {
    await fs.writeFile(path.join(cwd, file), content)
    await git(["add", file])
    await git(["commit", "-m", "Change", "-m", "Multiline commit body"], agent)
    return (await git(["rev-parse", "HEAD"])).stdout.trim()
  }
  const base = await commit("test/check.mjs", "check()\n", "writer")
  const verify = async (fixHead, options = {}) => {
    const { verifyFixRange } = await import("../src/brain_train/review/fix-range.mjs")
    return verifyFixRange(cwd, {
      attempt: { head: base, tier: "other-lab", reviewer: "peer", startedAt: "2000-01-01T00:00:00Z" },
      fixHead, lockedFiles: ["src/", "test/"], round: 1,
      limits: { enabled: true, maxFiles: 3, maxChangedLines: 10, maxRounds: 2 }, ...options,
    })
  }
  return { base, verify, commit, git }
}

test("range includes every reviewer commit with its actual trailer and line counts", async t => {
  const { verify, commit, base } = await rangeFixture(t)
  const first = await commit("src/with spaces.mjs", "one\n")
  const head = await commit("src/with spaces.mjs", "one\ntwo\n")
  assert.deepEqual(await verify(head), {
    fixBase: base, fixHead: head, round: 1, commits: [first, head], files: ["src/with spaces.mjs"], changedLines: 2,
  })
  await assert.rejects(verify(head, { round: 3 }), /limit is 2/)
  await assert.rejects(verify(head, { lockedFiles: ["test/"] }), /outside/)
  await assert.rejects(verify(await commit("src/x", "other\n", "writer")), /trailer/)
})

test("restoring a test in a later commit cannot hide an earlier removal", async t => {
  const { verify, commit } = await rangeFixture(t)
  await commit("test/check.mjs", "changed()\n")
  await commit("test/check.mjs", "check()\n")
  await assert.rejects(verify(await commit("src/x", "one\n")), /existing line/)
})

test("ambiguous attribution and unmeasurable binary edits cannot authorize fixes", async t => {
  const { verify, commit, git } = await rangeFixture(t)
  await assert.rejects(verify(await commit("src/file", Buffer.from([0, 2]))), /line count/)
  await git(["commit", "--allow-empty", "-m", "Ambiguous\n\nBtrain-Agent: writer\nBtrain-Agent: peer"])
  await assert.rejects(verify((await git(["rev-parse", "HEAD"])).stdout.trim()), /exactly one/)
})

const reviewArgs = ["handoff", "update", "--lane", "a", "--status", "needs-review", "--base", "main",
  "--preflight", "Check feature", "--changed", "feature.mjs", "--verification", "node --test",
  "--why", "Fix feature", "--gap", "None", "--review-ask", "Check behavior", "--no-dispatch"]
const submit = ["handoff", "fix", "--lane", "a", "--summary", "Correct the result"]
const confirm = ["handoff", "confirm-fix", "--lane", "a", "--summary", "Checked the fix range"]

async function reviewed(t, pr = true, { noVerify = false, pickup = false } = {}) {
  const repo = await fixture(t)
  const { cwd, git, btrain } = repo
  const project = path.join(cwd, ".btrain", "project.toml")
  let config = await fs.readFile(project, "utf8")
  const bin = path.join(cwd, "..", "bin")
  await fs.mkdir(bin)
  for (const name of ["codex", "claude"]) await fs.writeFile(path.join(bin, name), "#!/bin/sh\nexit 0\n", { mode: 0o755 })
  if (pickup) await fs.writeFile(path.join(bin, "codex"),
    '#!/bin/sh\nexec "' + process.execPath + '" "' + cli + '" handoff --lane a\n')
  config = config.replace(/\[agents\.runners\][\s\S]*?\n\[reviews\]/,
    '[agents.runners]\ncodex = "' + bin + '/codex"\nclaude = "' + bin + '/claude"\n\n[reviews]')
  if (pr) config = config.replace(/(\[pr_flow\]\n)enabled = false/, "$1enabled = true")
  await fs.writeFile(project, config + "\n[review]\nother_lab_window = \"1s\"\n")
  const edit = text => fs.writeFile(path.join(cwd, "feature.mjs"), text)
  const commit = (agent, text) => git(["commit", "-am", text], agent, {
    GIT_COMMITTER_DATE: new Date(Date.now() + 2000).toISOString(),
  })
  await edit("one\n")
  await git(["add", "-A"])
  await git(["commit", "-m", "Base"])
  await git(["checkout", "-b", "feature"])
  await btrain(["handoff", "claim", "--task", "Change feature", "--lane", "a", "--owner", "codex",
    "--reviewer", "claude", "--files", "feature.mjs"])
  await edit("two\n")
  await commit("codex", "Work")
  await btrain(reviewArgs)
  await btrain(["handoff", "--lane", "a"], "claude")
  await edit("three\n")
  if (noVerify) {
    await git(["commit", "--no-verify", "-am", "Unattributed"], "claude", { GIT_COMMITTER_DATE: new Date(Date.now() + 2000).toISOString() })
  } else await commit("claude", "Reviewer fix")
  const events = async () => (await fs.readFile(path.join(cwd, ".btrain/events/lane-a.jsonl"), "utf8"))
    .trim().split("\n").map(line => JSON.parse(line))
  return { ...repo, events, edit, commit }
}

test("manual fix pins the range, blocks reviewer commits, rejects stale confirmation and reopens only the amended range", async t => {
  const { git, btrain, events, edit, commit } = await reviewed(t)
  await assert.rejects(btrain(["handoff", "resolve", "--lane", "a", "--summary", "Approve"], "claude"))
  await btrain(submit, "claude")
  const proof = (await events()).findLast(event => event.type === "fix-applied").details
  assert.equal(proof.fixHead, (await git(["rev-parse", "HEAD"])).stdout.trim())
  assert.equal(proof.fixBase, (await git(["rev-parse", "HEAD^"])).stdout.trim())
  await assert.rejects(btrain(reviewArgs), /after fixHead/)
  await edit("four\n")
  await assert.rejects(commit("claude", "Another fix"), /blocked commit/)
  await commit("codex", "Amend")
  await assert.rejects(btrain(confirm), /after fixHead/)
  await btrain(reviewArgs)
  const log = await events()
  const request = log.findLast(event => event.type === "review-request")
  assert.ok(log.findLastIndex(e => e.type === "fix-confirmed") < log.findLastIndex(e => e.type === "update"))
  assert.equal(request.details.base, proof.fixHead)
  assert.equal(request.details.head, (await git(["rev-parse", "HEAD"])).stdout.trim())
  assert.equal(log.findLast(event => event.type === "fix-confirmed").details.how, "amend")
  await btrain(["handoff", "--lane", "a"], "claude")
  await btrain(["handoff", "resolve", "--lane", "a", "--summary", "Checked amendment"], "claude")
})

test("local confirmation records approval before terminal resolve and releases locks", async t => {
  const { btrain, events } = await reviewed(t, false)
  await btrain(submit, "claude")
  await btrain(confirm)
  const log = await events()
  const index = log.findLastIndex(event => event.type === "fix-confirmed")
  assert.ok(index > 0)
  assert.equal(log[index + 1].type, "resolve")
  assert.equal(log[index + 1].after.status, "resolved")
  assert.doesNotMatch((await btrain(["locks"])).stdout, /feature\.mjs/)
})

test("unattributed commits cannot be published as reviewer fixes", async t => {
  const { btrain, events } = await reviewed(t, true, { noVerify: true })
  await assert.rejects(btrain(submit, "claude"), /Btrain-Agent/)
  assert.equal((await events()).some(event => event.type === "fix-applied"), false)
})

test("an unavailable owner escalates once, then only confirmation authorizes linking a PR", async t => {
  const { btrain, events, cwd } = await reviewed(t)
  const { refusePrLinkWithoutReview } = await import("../src/brain_train/local_review.mjs")
  await btrain(submit, "claude")
  const pending = (await events()).findLast(event => event.type === "fix-applied")
  const auth = lane => refusePrLinkWithoutReview(cwd, { lane, laneId: "a", prNumber: "12" })
  assert.ok(await auth(pending.after))
  const { checkFixDeadline } = await import("../src/brain_train/review/fixes.mjs")
  await checkFixDeadline(cwd, "a")
  assert.equal((await events()).filter(event => event.details?.reason === "fix-unconfirmed").length, 1)
  await assert.rejects(btrain([...reviewArgs, "--override-id", "not-a-commit"]), /after fixHead/)
  await assert.rejects(btrain(["handoff", "update", "--lane", "a", "--status", "fix-confirmation"]))
  await btrain(confirm)
  const approved = (await events()).findLast(event => event.type === "fix-confirmed")
  assert.equal(approved.after.status, "ready-for-pr")
  assert.equal(await auth(approved.after), null)
  assert.match((await btrain(["locks"])).stdout, /feature\.mjs/)
})

test("owner pickup in the dispatched round stops escalation without confirming", async t => {
  const { btrain, events } = await reviewed(t, true, { pickup: true })
  const result = await btrain(submit, "claude")
  const log = await events()
  assert.ok(log.some(event => event.type === "review-pickup" && event.actor === "codex" && event.details.fixHead), result.stdout)
  assert.equal(log.some(event => event.type === "fix-confirmed" || event.details?.reason === "fix-unconfirmed"), false)
})

test("a lost confirmation cannot let a reviewer approve their own retained commit", async t => {
  const { rejectOwnUnconfirmedFix } = await import("../src/brain_train/review/fix-range.mjs")
  const { cwd, git, events, btrain } = await reviewed(t)
  await btrain(submit, "claude")
  const tip = (await git(["rev-parse", "HEAD"])).stdout.trim()
  await assert.rejects(rejectOwnUnconfirmedFix(cwd, await events(), tip, "claude"), /unconfirmed fix/)
  await btrain(confirm)
  await rejectOwnUnconfirmedFix(cwd, await events(), tip, "claude")
})

for (const how of ["confirm-fix", "amend"]) {
  test("interrupted owner publication retries exactly once for " + how, async t => {
    const { btrain, cwd, events, edit, commit } = await reviewed(t, false)
    await btrain(submit, "claude")
    if (how === "amend") {
      await edit("four\n")
      await commit("codex", "Amend")
    }
    const interrupt = path.join(cwd, "..", "interrupt.mjs")
    await fs.writeFile(interrupt, `
      import fs from "node:fs/promises"
      const append = fs.appendFile
      fs.appendFile = async (...args) => {
        await append(...args)
        if (String(args[0]).endsWith("lane-a.jsonl") && JSON.parse(args[1]).type === "fix-confirmed") process.exit(76)
      }
    `)
    await assert.rejects(exec(process.execPath, ["--import", interrupt, cli, ...(how === "amend" ? reviewArgs : confirm)], {
      cwd, env: { ...withoutLaneScope(), BRAIN_TRAIN_HOME: path.join(cwd, "..", "home"), BTRAIN_AGENT: "codex" },
    }), { code: 76 })
    assert.match((await btrain(["locks"])).stdout, /feature\.mjs/)
    // Advance only the temporary fixture's dead process tokens past the
    // stale timeout. The CLI itself must reclaim both mutexes.
    const dir = cwd
    for (const name of await fs.readdir(dir, { recursive: true })) {
      if (path.basename(name).startsWith("owner-")) await fs.utimes(path.join(dir, name), 1, 1)
    }
    await btrain(how === "amend" ? reviewArgs : confirm)
    const log = await events()
    assert.equal(log.filter(e => e.type === "fix-confirmed").length, 1)
    assert.equal(log.findLast(e => e.after?.status).after.status, how === "amend" ? "needs-review" : "resolved")
  })
}

test("reviewer safety checks cover intermediate commits without printing matched values", async t => {
  const { commit, verify } = await rangeFixture(t)
  const synthetic = "AKIA" + "0".repeat(16)
  const first = await commit("src/config.mjs", 'export const id = "' + synthetic + '"\n')
  const last = await commit("src/config.mjs", "export const id = process.env.ID\n")
  for (const tip of [last, first]) {
    await assert.rejects(verify(tip), error => {
      assert.match(error.message, /hardcoded-secret/)
      assert.ok(!error.message.includes(synthetic))
      return true
    })
  }
})
