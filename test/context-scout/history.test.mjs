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
