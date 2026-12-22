import test from "node:test"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { appendFileSync, existsSync } from "node:fs"
import { join } from "node:path"
import { btrainCli, managed, reviewFields } from "./lane.mjs"

const attached = x => x.log().filter(e => e.type === "context-attached")

test("attach binds a filtered receipt to the active claim once, with prior spend", t => {
  const x = managed(t)
  x.claim()
  const saved = x.save()
  const before = x.handoff()
  const out = x.btrain(["context", "attach", saved.id, "--lane", "a", "--task", x.task])
  assert.equal(out.code, 0, out.text)
  const again = x.btrain(["context", "attach", saved.id, "--lane", "a", "--task", x.task])
  assert.equal(again.code, 0, again.text)
  assert.match(again.stdout, /already attached/i)
  assert.equal(attached(x).length, 1)
  const [{ details }] = attached(x)
  assert.deepEqual(details.receipt.spend, saved.spend)
  assert.equal(details.receipt.question, x.task)
  assert.ok(details.receipt.sources.some(s => s.path === "src/delivery.js"))
  const text = JSON.stringify(x.log()) + out.text
  assert.ok(!text.includes(saved.id), "the private ID stays private")
  assert.ok(!text.includes(join(x.base, "private")), "no private storage path")
  assert.ok(!text.includes("return 1"), "no source bodies")
  assert.equal(x.handoff(), before, "attaching leaves the lane record alone")
})

test("a later revision replaces the receipt and counts only new spend", t => {
  const x = managed(t)
  x.claim()
  const saved = x.save()
  x.ok(["context", "attach", saved.id, "--lane", "a", "--task", x.task])
  const more = x.scout("ask", saved.id, "Where is the delivery rule documented?", "--json")
  assert.equal(more.status ?? more.code, 0, more.text)
  const next = JSON.parse(more.stdout)
  x.ok(["context", "attach", saved.id, "--lane", "a"])
  assert.equal(attached(x).length, 2)
  const { json } = x.local()
  assert.equal(json.receipts.length, 1)
  assert.deepEqual(json.spend, next.spend)
  assert.equal(json.receipts[0].question, x.task, "the earlier question text is kept")
})

test("simultaneous attachments publish one receipt", async t => {
  const x = managed(t)
  x.claim()
  const saved = x.save()
  const codes = await Promise.all([1, 2, 3].map(() => new Promise(done => {
    spawn(process.execPath, [btrainCli, "context", "attach", saved.id, "--lane", "a"],
      { cwd: x.repo, env: { ...x.env, BTRAIN_AGENT: "claude" }, stdio: "ignore" }).on("exit", done)
  })))
  assert.deepEqual(codes, [0, 0, 0])
  assert.equal(attached(x).length, 1)
})

test("another project, worktree or unknown ID is refused without details", t => {
  const x = managed(t)
  const other = managed(t)
  x.claim()
  const foreign = other.save()
  for (const id of [foreign.id, "f".repeat(32), "../escape"]) {
    const out = x.btrain(["context", "attach", id, "--lane", "a"], { CONTEXT_SCOUT_HOME: other.env.CONTEXT_SCOUT_HOME })
    assert.notEqual(out.code, 0)
    assert.doesNotMatch(out.text, /delivery|private|escape/)
  }
  const saved = x.save()
  const tree = join(x.base, "tree")
  x.git("worktree", "add", "-q", "-b", "side", tree)
  const out = x.btrain(["context", "attach", saved.id, "--lane", "a"], {}, tree)
  assert.notEqual(out.code, 0)
  assert.equal(attached(x).length, 0)
})

test("a recycled or different lane cannot inherit a receipt", t => {
  const x = managed(t)
  x.claim()
  x.claim([], "b")
  const saved = x.save()
  x.ok(["context", "attach", saved.id, "--lane", "a"])
  const second = x.btrain(["context", "attach", saved.id, "--lane", "b"])
  assert.notEqual(second.code, 0)
  assert.match(second.text, /another claim/)
  x.ok(["handoff", "resolve", "--lane", "a", "--summary", "done", "--actor", "codex", "--final"], { BTRAIN_AGENT: "codex" })
  x.claim()
  const { json } = x.local()
  assert.equal(json.receipts.length, 0)
  const reuse = x.btrain(["context", "attach", saved.id, "--lane", "a"])
  assert.notEqual(reuse.code, 0)
  assert.match(reuse.text, /another claim/)
})

test("only the verified owner of an active claim may attach", t => {
  const x = managed(t)
  const saved = x.save()
  assert.notEqual(x.btrain(["context", "attach", saved.id, "--lane", "a"]).code, 0, "no claim")
  x.claim()
  for (const [args, env] of [
    [["--lane", "a"], { BTRAIN_AGENT: "codex" }],
    [["--lane", "a"], { BTRAIN_LANE_LOCKED: "1", BTRAIN_LANE: "a" }],
    [["--lane", "a"], { BTRAIN_PEER_REVIEW: "1" }],
    [["--lane", "z"], {}],
    [[], {}],
    [["--lane", "a", "--task", "A different question"], {}],
  ]) assert.notEqual(x.btrain(["context", "attach", saved.id, ...args], env).code, 0, JSON.stringify([args, env]))
  assert.equal(attached(x).length, 0)
})

test("a changed audience withholds the receipt until the new owner attaches", t => {
  const x = managed(t)
  x.claim()
  x.ok(["context", "attach", x.save().id, "--lane", "a"])
  assert.equal(x.local({ BTRAIN_AGENT: "codex" }).json.receipts.length, 1, "the assigned reviewer")
  const stranger = x.local({ BTRAIN_AGENT: "gemini" })
  assert.notEqual(stranger.code, 0)
  assert.doesNotMatch(stranger.text, /src\/delivery/)
  x.ok(["handoff", "update", "--lane", "a", "--owner", "gemini", "--actor", "claude"])
  const { json } = x.local({ BTRAIN_AGENT: "gemini" })
  assert.equal(json.receipts.length, 0)
  assert.ok(json.gaps.some(gap => /owner changed/.test(gap)))
})

test("a claim that changes during attachment is refused", async t => {
  const x = managed(t)
  x.claim()
  const saved = x.save()
  const log = join(x.repo, ".btrain/events/lane-a.jsonl")
  const { withFileLock } = await import("../../src/brain_train/core.mjs")
  const code = await withFileLock(join(x.repo, ".btrain/collab/HANDOFF_A.md.lock"), async () => {
    const child = spawn(process.execPath, [btrainCli, "context", "attach", saved.id, "--lane", "a"],
      { cwd: x.repo, env: { ...x.env, BTRAIN_AGENT: "claude" }, stdio: ["ignore", "ignore", "pipe"] })
    let text = ""
    child.stderr.on("data", chunk => { text += chunk })
    const done = new Promise(finish => child.on("exit", status => finish({ status, text })))
    // The outer lock file shows that attachment is past its first claim check.
    const outer = join(x.repo, ".btrain/context-attach.lock")
    for (let i = 0; i < 200 && !existsSync(outer); i++) await new Promise(next => setTimeout(next, 25))
    assert.ok(existsSync(outer))
    const claim = x.log().find(e => e.type === "claim")
    appendFileSync(log, JSON.stringify({ ...claim, recordedAt: "2030-01-01T00:00:00.000Z" }) + "\n")
    return { done }
  }).then(({ done }) => done)
  assert.notEqual(code.status, 0)
  assert.match(code.text, /claim changed/)
  assert.equal(attached(x).length, 0)
})

test("attachment needs the lane's branch and an open working status", t => {
  const x = managed(t)
  x.claim()
  x.git("switch", "-qc", "elsewhere")
  const wrong = x.btrain(["context", "attach", x.save().id, "--lane", "a"])
  assert.match(wrong.text, /own worktree and branch/)
  x.git("switch", "-q", "-")
  const saved = x.save()
  x.write("src/delivery.js", "export function retryDelivery() { return 2 }\n")
  x.ok(["handoff", "update", "--lane", "a", "--status", "needs-review", "--actor", "claude", "--no-dispatch", ...reviewFields])
  const late = x.btrain(["context", "attach", saved.id, "--lane", "a"])
  assert.match(late.text, /active claim/)
  assert.equal(attached(x).length, 0)
})
