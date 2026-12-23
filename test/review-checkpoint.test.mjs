import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"
import { promisify } from "node:util"
import { checkCommand, fingerprint, reusable, runCheck } from "../src/brain_train/review/checkpoint.mjs"

const exec = promisify(execFile)
async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "btrain-evidence-"))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const cwd = path.join(await fs.realpath(dir), "work")
  const home = path.join(dir, "home")
  await fs.mkdir(cwd)
  const git = async (...args) => (await exec("git", args, { cwd })).stdout.trim()
  await git("init", "-q")
  await fs.writeFile(path.join(cwd, "test.mjs"), "console.log('private output')\n")
  await fs.writeFile(path.join(cwd, ".gitignore"), ".env\n")
  await git("add", ".")
  await git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "base")
  const head = await git("rev-parse", "HEAD")
  const argv = ["node", "--test", "test.mjs"]
  const events = []
  const attempt = { attemptId: "one", requestId: "first", deadline: new Date(Date.now() + 60_000).toISOString() }
  const transaction = fn => fn({
    events, attempt, lane: { reviewHead: head },
    append: (type, details) => events.push({ type, details: { ...attempt, ...details } }),
  })
  const run = opts => runCheck({ home, repoRoot: cwd, actor: "peer", argv, transaction, ...opts })
  return { cwd, home, head, git, argv, run, attempt, events }
}

test("accepts only the test commands a peer can already use", () => {
  for (const argv of [["npm", "test"], ["node", "--test"], ["node", "--test", "test/a.test.mjs"]]) {
    assert.deepEqual(checkCommand(argv), argv)
  }
  for (const argv of [["npm", "test", "--", "--flag"], ["npm", "run", "build"], ["node", "-e", "x"],
    ["node", "--test", "--import=x.js"], ["node", "--test", "../outside.js"], ["sh", "-c", "true"]]) {
    assert.throws(() => checkCommand(argv), /review check/)
  }
})

test("source fingerprints include dirty, ignored and untracked inputs, command, toolchain and environment", async t => {
  const { cwd, git, home, argv, head } = await fixture(t)
  const binary = path.join(home, "binary")
  await fs.mkdir(home)
  await fs.writeFile(binary, "v1")
  const source = opts => fingerprint({ cwd, home, argv, head, binary, env: { VERSION: "1" }, ...opts })
  const original = await source()
  assert.ok(original)
  await fs.mkdir(path.join(cwd, "agentchattr/.venv/bin"), { recursive: true })
  await fs.symlink(process.execPath, path.join(cwd, "agentchattr/.venv/bin/python"))
  await fs.mkdir(path.join(cwd, ".zvec-grep"))
  await fs.writeFile(path.join(cwd, ".zvec-grep/LOCK"), "volatile")
  await fs.mkdir(path.join(cwd, ".claude/collab"), { recursive: true })
  await fs.writeFile(path.join(cwd, ".claude/collab/FEEDBACK_LOG.md"), "tracked")
  await git("add", ".claude/collab/FEEDBACK_LOG.md")
  const tracked = await source()
  assert.ok(tracked)
  assert.notDeepEqual(tracked, original)
  await git("reset", "-q", "HEAD", "--", ".claude/collab/FEEDBACK_LOG.md")
  assert.deepEqual(await source(), original)
  assert.notDeepEqual(await source({ argv: ["npm", "test"] }), original)
  assert.notDeepEqual(await source({ env: { VERSION: "2" } }), original)
  await fs.writeFile(binary, "v2")
  assert.notDeepEqual(await source(), original)
  await fs.writeFile(binary, "v1")
  for (const name of ["untracked", ".env", "test.mjs"]) {
    const file = path.join(cwd, name)
    await fs.writeFile(file, "changed")
    assert.notDeepEqual(await source(), original)
    if (name === "test.mjs") await git("restore", name)
    else await fs.unlink(file)
    assert.deepEqual(await source(), original)
  }
  await git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-qm", "moved")
  assert.equal(await source(), null)
})

test("reuse requires a matching reviewer, request, completed success and intact private receipt", async t => {
  const { home, run, attempt, events } = await fixture(t)
  const last = () => events.at(-1)
  assert.equal(await run(), 0)
  const previous = last()
  const directory = path.join(home, "review-evidence")
  const file = path.join(directory, previous.details.evidence + ".json")
  const bytes = await fs.readFile(file, "utf8")
  assert.doesNotMatch(bytes, /private output/)
  const { source } = JSON.parse(bytes)
  assert.ok(source)
  const valid = opts => reusable({ directory, previous, source, actor: "peer", requestId: "first", ...opts })
  assert.equal(await valid(), true)
  assert.equal(await valid({ actor: "author" }), false)
  assert.equal(await valid({ requestId: "new" }), false)
  assert.equal(await valid({ now: Date.now() + 86400000 }), false)
  assert.equal(await valid({ previous: events[0] }), false)
  assert.equal(await valid({ previous: { ...previous, details: { ...previous.details, code: 1 } } }), false)
  attempt.attemptId = "two"
  await run()
  assert.equal(last().type, "review-check-reused")
  await fs.writeFile(file, bytes + " ")
  assert.equal(await valid(), false)
  await run()
  assert.equal(last().type, "review-check-finished")
  await run({ fresh: true })
  assert.equal(last().type, "review-check-finished")
  attempt.requestId = "different"
  await run()
  assert.equal(last().type, "review-check-finished")
  await fs.rm(directory, { recursive: true })
  assert.equal(await valid(), false)
})

test("a concurrent check cannot launch twice or supersede the original, even with --fresh", async t => {
  const { cwd, home, events, run } = await fixture(t)
  await fs.mkdir(home)
  const launches = path.join(home, "launches")
  const release = path.join(home, "release")
  await fs.writeFile(path.join(cwd, "other.mjs"), "export {}\n")
  // Keep the first real child alive until both duplicate calls have returned.
  await fs.writeFile(path.join(cwd, "test.mjs"), `
    import fs from "node:fs"
    import { setTimeout as delay } from "node:timers/promises"
    const launches = ${JSON.stringify(launches)}
    const first = !fs.existsSync(launches)
    fs.appendFileSync(launches, "run\\n")
    if (first) {
      const deadline = Date.now() + 15000
      while (!fs.existsSync(${JSON.stringify(release)})) {
        if (Date.now() >= deadline) throw Error("release timed out")
        await delay(20)
      }
    }
  `)
  const first = run()
  try {
    const deadline = Date.now() + 10000
    while (!await fs.stat(launches).catch(() => null)) {
      if (Date.now() > deadline) throw Error("child never started")
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    assert.equal(await run({ argv: ["node", "--test", "other.mjs"] }), 0)
    for (const fresh of [false, true]) {
      await assert.rejects(run({ fresh }), /already started/)
    }
  } finally {
    await fs.writeFile(release, "")
    assert.equal(await first, 0)
  }
  assert.equal(await run(), 0)
  assert.equal(await fs.readFile(launches, "utf8"), "run\n")
  const original = events.filter(event => event.details.checkId === events[0].details.checkId)
  assert.deepEqual(original.map(e => e.type), ["review-check-started", "review-check-finished", "review-check-reused"])
  assert.equal(events[2].type, "review-check-finished")
  assert.notEqual(events[2].details.checkId, events[0].details.checkId)
})

test("a new attempt reruns a check that never finished in the previous attempt", async t => {
  const { run, events, attempt } = await fixture(t)
  await run()
  events.pop()
  attempt.attemptId = "replacement"
  assert.equal(await run(), 0)
  assert.deepEqual(events.map(e => e.type), ["review-check-started", "review-check-started", "review-check-finished"])
})

test("a failed receipt write does not prevent a retry in the same attempt", async t => {
  const { home, run, events } = await fixture(t)
  await fs.mkdir(home)
  const directory = path.join(home, "review-evidence")
  await fs.writeFile(directory, "blocked")
  await assert.rejects(run(), { code: "EEXIST" })
  assert.equal(events.at(-1).type, "review-check-finished")
  assert.notEqual(events.at(-1).details.code, 0)
  assert.equal(events.at(-1).details.aborted, true)
  assert.equal(events.at(-1).details.evidence, undefined)
  await fs.unlink(directory)
  assert.equal(await run(), 0)
  assert.equal(events.at(-1).type, "review-check-finished")
})

test("a superseded check cannot mark its replacement failed during cleanup", async t => {
  const { run, events, attempt, head } = await fixture(t)
  const transaction = async fn => {
    if (events.length === 1) {
      attempt.attemptId = "replacement"
      events.push({ type: "review-check-started", details: {
        ...events[0].details, ...attempt, runId: "replacement-run",
      } })
    }
    return fn({
      events, attempt, lane: { reviewHead: head },
      append: (type, details) => events.push({ type, details: { ...attempt, ...details } }),
    })
  }
  await assert.rejects(run({ transaction }), /superseded/)
  assert.deepEqual(events.map(e => e.type), ["review-check-started", "review-check-started"])
})

test("a dead local check can be retried in the same attempt, while live and unknown holders stay reserved", async t => {
  const { run, events } = await fixture(t)
  await run()
  events.pop()
  const first = events[0].details
  const { stdout } = await exec(process.execPath, ["-p", "process.pid"])
  const dead = Number(stdout)
  const { machine, pidSpace, install, ...legacy } = first
  const remote = { ...legacy, pid: dead, host: "remote" }
  const cases = [{ ...first, pid: process.pid }, { ...first, pid: null }, { ...first, pid: -1 }, remote]
  // The same hostname never outweighs evidence of another process table.
  for (const host of [first.host, "remote"]) {
    cases.push({ ...remote, host, machine: "other" }, { ...remote, host, pidSpace: "other" })
  }
  for (const details of cases) {
    events[0].details = details
    await assert.rejects(run({ fresh: true }), /already started/)
  }
  // An older btrain records only the hostname.
  events[0].details = { ...legacy, pid: dead }
  assert.equal(await run({ fresh: true }), 0)
  assert.equal(events[1].details.pid, process.pid)
  assert.match(events[1].details.host, /^[a-f0-9]{64}$/)
  assert.equal(events.at(-1).details.code, 0)
})
