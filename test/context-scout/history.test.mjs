import "../helpers/session-env.mjs"
import test from "node:test"
import assert from "node:assert/strict"
import { fixture } from "./repo.mjs"
import { scout } from "../../src/context_scout/scout.mjs"
import { writeFileSync } from "node:fs"
import { join } from "node:path"

test("history traces a moved definition and distinguishes shallow evidence", async t => {
  const { repo, git } = fixture(t, { "old.js": "function sendParcel() {}" })
  const first = git("rev-parse", "HEAD").toString().trim()
  git("mv", "old.js", "new.js")
  git("commit", "-qm", "Move parcel dispatch")
  const opts = { repo, task: "sendParcel", history: true }
  const r = await scout(opts)
  assert.ok(r.commits.some(x => x.sha === first))
  assert.ok(r.commits.some(x => x.basis.includes("blame")))
  assert.equal(r.verified, false)
  writeFileSync(join(repo, ".git/shallow"), git("rev-parse", "HEAD"))
  const shallow = await scout(opts)
  assert.equal(shallow.partial, true)
  assert.match(shallow.gaps.join(" "), /shallow/i)
})

test("history respects literal scopes and exposes unavailable history", async t => {
  const { repo, git, write } = fixture(t, { "a[1].js": "dispatch()", "b.js": "dispatch()" })
  write("b.js", "dispatch(1)")
  git("commit", "-qam", "dispatch restricted")
  const head = git("rev-parse", "HEAD").toString().trim()
  const opts = { repo, task: "dispatch", history: true, scope: ["a[1].js"] }
  assert.ok(!(await scout(opts)).commits.some(c => c.sha === head))
  git("checkout", "--orphan", "empty")
  assert.match((await scout(opts)).gaps.join(" "), /history/i)
})

test("working changes cannot inherit a committed line attribution", async t => {
  const { repo, write } = fixture(t, { "one.js": "function oldName() {}" })
  write("one.js", "function newName() {}")
  const r = await scout({ repo, task: "newName", history: true })
  assert.ok(!r.commits.some(c => c.basis.includes("blame")))
  assert.match(r.gaps.join(" "), /changed/i)
})

test("unscoped history follows a single rename and never reports unseen old text", async t => {
  const { repo, git, write } = fixture(t, { "start.js": "export function oldParcel() {\n  return 42\n}\n" })
  const origin = git("rev-parse", "HEAD").toString().trim()
  git("mv", "start.js", "dispatch.js")
  git("commit", "-qm", "move implementation")
  write("dispatch.js", "export function nextParcel() {\n  return 42\n}\n")
  git("commit", "-qam", "rename function")
  const r = await scout({ repo, task: "nextParcel", history: true })
  assert.ok(r.commits.some(x => x.sha === origin && x.basis.includes("rename")))
  assert.ok(!JSON.stringify(r).includes("oldParcel"))
  const scoped = await scout({ repo, task: "nextParcel", history: true, scope: ["dispatch.js"] })
  assert.ok(!scoped.commits.some(x => x.basis.includes("rename")))
})

test("missing commit objects leave current results available and intent unknown", async t => {
  const { repo, git } = fixture(t, { "a.js": "function queueOrder() {}" })
  const ref = git("symbolic-ref", "HEAD").toString().trim()
  writeFileSync(join(repo, ".git", ref), "1".repeat(40) + "\n")
  const r = await scout({ repo, task: "queueOrder", history: true })
  assert.equal(r.sources[0].id, "a.js:1")
  assert.equal(r.partial, true)
  assert.equal(r.verified, false)
  assert.match(r.gaps.join(" "), /history unavailable/i)
  assert.deepEqual(r.commits, [])
})
