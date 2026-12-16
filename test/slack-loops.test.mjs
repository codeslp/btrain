import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { createLoopTracker, pruneLoopLogs } from "../src/brain_train/slack/loops.mjs"

async function fixture(t) {
  const slackDir = await fs.mkdtemp(path.join(os.tmpdir(), "loop-test-"))
  t.after(() => fs.rm(slackDir, { recursive: true, force: true }))
  const cli = path.join(slackDir, "child.cjs")
  await fs.writeFile(cli, 'console.log("private", process.env.BTRAIN_SLACK_BOT_TOKEN || "clean"); setTimeout(() => process.exit(7), 10000); setInterval(() => { if (require("node:fs").existsSync("done")) process.exit(7) }, 20)')
  return { cli, cwd: slackDir, env: { BTRAIN_SLACK_BOT_TOKEN: "sensitive" }, slackDir }
}

test("detach without waiting, keep output private, recover the exit or report unknown after restart", async t => {
  const options = await fixture(t)
  const tracker = createLoopTracker()
  const child = await tracker.launch(["loop", "--lane", "a", "--max-rounds", "1"], options)
  const restarted = createLoopTracker()
  assert.equal(await tracker.completed(child), undefined)
  assert.equal(await restarted.completed(child), undefined)
  assert.equal(await restarted.completed({ ...child, processStart: "invalid" }), undefined)
  assert.ok(child.processStart)
  assert.deepEqual(await restarted.completed({ ...child, processStart: "Mon Jan  1 00:00:00 2001" }), { code: null })
  assert.equal(await restarted.completed({ pid: process.pid }), undefined)
  await fs.writeFile(path.join(options.cwd, "done"), "")
  for (let i = 0; i < 200 && await tracker.completed(child) === undefined; i++) await delay(20)
  assert.deepEqual(await tracker.completed(child), { code: 7 })
  assert.deepEqual(await restarted.completed(child), { code: null })
  assert.equal((await fs.stat(child.log)).mode & 0o777, 0o600)
  assert.equal(await fs.readFile(child.log, "utf8"), "private clean\n")
  assert.deepEqual(await tracker.completed({ ...child, log: "different" }), { code: null })
  await assert.rejects(async () => tracker.completed({ pid: -1 }))
})

test("only expired owned loop logs are pruned, never live logs or links", async t => {
  const { slackDir } = await fixture(t)
  const runs = path.join(slackDir, "runs")
  await fs.mkdir(runs, { mode: 0o700 })
  const paths = ["a", "b", "c", "d"].map(c => path.join(runs, "loop-" + c.repeat(32) + ".log"))
  const [old, live, recent, link] = paths
  const other = path.join(runs, "unrelated.log")
  for (const file of [old, live, recent, other]) {
    await fs.writeFile(file, "private", { mode: 0o600 })
    if (file !== recent) await fs.utimes(file, 1, 1)
  }
  await fs.symlink(other, link)
  await pruneLoopLogs(slackDir, [{ log: live }], Date.now())
  await assert.rejects(fs.access(old), { code: "ENOENT" })
  for (const file of [live, recent, link, other]) await fs.access(file)
})

test("no launch or cleanup through a linked runs directory", async t => {
  const options = await fixture(t)
  await fs.symlink(options.slackDir, path.join(options.slackDir, "runs"))
  await assert.rejects(createLoopTracker().launch(["loop"], options))
  await pruneLoopLogs(options.slackDir, [], Date.now())
  await fs.access(options.cli)
})

test("a tracked child that receives a signal has a known termination", async t => {
  const options = await fixture(t)
  await fs.writeFile(options.cli, 'process.kill(process.pid, "SIGKILL")')
  const tracker = createLoopTracker()
  const child = await tracker.launch(["loop"], options)
  for (let i = 0; i < 200 && await tracker.completed(child) === undefined; i++) await delay(20)
  assert.deepEqual(await tracker.completed(child), { code: null, signal: "SIGKILL" })
})

test("a missing cwd rejects launch without an uncaught child error", async t => {
  const options = await fixture(t)
  options.cwd = path.join(options.slackDir, "missing")
  await assert.rejects(createLoopTracker().launch(["loop"], options), { code: "ENOENT" })
})
