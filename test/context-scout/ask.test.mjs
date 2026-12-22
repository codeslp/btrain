import test from "node:test"
import assert from "node:assert/strict"
import { setup, cli } from "./continuity.mjs"
import { execFile } from "node:child_process"
import { promisify } from "node:util"

test("follow-ups preserve scope, parent, prior spend and unrelated fresh leads", t => {
  const f = setup(t)
  const saved = f.save()
  const { id } = saved
  f.run(["ask", id, "what about it?"], 2)
  f.run(["ask", id, "uniqueBeta", "--scope", "."], 2)
  f.run(["ask", id, "uniqueBeta", "--audience", "public"], 2)
  const next = f.run(["ask", id, "uniqueBeta"])
  assert.equal(next.revision, 2)
  assert.equal(next.questions[1].parent, next.questions[0].id)
  assert.equal(next.spend.bytes, saved.spend.bytes + next.counts.bytes)
  assert.ok(next.sources.every(s => s.path.startsWith("src/")))
  f.write("src/one.js", "removed")
  assert.deepEqual(f.run(["refresh", id]).sources.map(s => s.path), ["src/two.js"])
  assert.equal(f.run(["gaps", id]).sources.length, 0)
})

test("two writers cannot replace the same revision", async t => {
  const f = setup(t)
  const { id } = f.save()
  const append = task => promisify(execFile)(process.execPath, [cli, "ask", id, task, "--revision", "1", "--json"],
    { cwd: f.repo, env: f.env })
  const results = await Promise.allSettled([append("uniqueBeta"), append("otherTarget")])
  assert.equal(results.filter(r => r.status === "fulfilled").length, 1)
  assert.equal(f.run(["show", id]).questions.length, 2)
})

test("an explicit follow-up criterion is distinct even for a repeated question", t => {
  const f = setup(t)
  const { id } = f.save()
  const next = f.run(["ask", id, "uniqueAlpha", "--criterion", "verification"])
  assert.deepEqual(next.criteria.map(c => c.id), ["q1.implementation", "q2.verification"])
  assert.equal(next.criteria[1].state, "unknown")
  assert.equal(f.run(["ask", id, "uniqueAlpha", "--criterion", "verification"]).revision, 2)
})
