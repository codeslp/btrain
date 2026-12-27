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
  const run = (cmd, args, agent = "codex") => exec(cmd, args, {
    cwd, env: { ...withoutLaneScope(), BRAIN_TRAIN_HOME: path.join(root, "home"), BTRAIN_AGENT: agent },
  })
  const git = (args, agent) => run("git", args, agent)
  const btrain = (args, agent) => run(process.execPath, [cli, ...args], agent)
  await git(["init", "-q", "-b", "main"])
  await git(["config", "user.name", "Test"])
  await git(["config", "user.email", "test@example.com"])
  await btrain(["init", cwd, "--hooks"])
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
