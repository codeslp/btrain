import "../helpers/session-env.mjs"
import test from "node:test"
import assert from "node:assert/strict"
import { fixture } from "./repo.mjs"
import { investigation } from "./investigation.mjs"

test("reuse stays within one scope, rechecks contents and inventory, and ends at close", async t => {
  const { repo, write, git } = fixture(t, { "src/a.js": "const alpha = 1", "b.js": "const other = 0" })
  const scope = ["src"]
  const session = investigation(repo, scope, async rows => rows.map(() => [1]))
  scope.pop()
  assert.deepEqual(await session.route("alpha"), { state: "built", scope: ["src/a.js"] })
  assert.equal((await session.route("another question")).state, "reused")
  write("src/a.js", "const delta = 1")
  assert.equal((await session.route("delta")).state, "built")
  write("src/c.js", "const gamma = 2")
  git("add", "src/c.js")
  assert.equal((await session.route("gamma")).scope.length, 2)
  git("rm", "-f", "src/c.js")
  assert.deepEqual(await session.route("alpha"), { state: "built", scope: ["src/a.js"] })
  session.close()
  await assert.rejects(session.route("alpha"), /closed/)
})

test("withheld query or unavailable model falls back to original scope", async t => {
  const { repo } = fixture(t, { "src/a.js": "const alpha = 1" })
  let calls = 0
  const session = investigation(repo, ["src"], async () => { calls++; throw Error() })
  const fallback = { state: "fallback", scope: ["src"] }
  assert.deepEqual(await session.route("password"), fallback)
  assert.equal(calls, 0)
  assert.deepEqual(await session.route("alpha"), fallback)
  assert.equal(calls, 1)
})
