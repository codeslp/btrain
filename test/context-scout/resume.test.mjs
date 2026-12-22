import test from "node:test"
import assert from "node:assert/strict"
import { join } from "node:path"
import { chmodSync, readFileSync, writeFileSync, existsSync, symlinkSync } from "node:fs"
import { setup } from "./continuity.mjs"

test("private references, dirty bytes, relocation, changed line and explicit rediscovery", t => {
  const f = setup(t)
  const { id } = f.save()
  assert.match(id, /^[a-f0-9]{32}$/)
  const path = join(f.base, ".context-scout", id + ".json")
  assert.doesNotMatch(readFileSync(path, "utf8"), /uniqueAlpha|privateBody/)
  const shown = f.run(["show", id])
  assert.equal(shown.counts.scanned, 0)
  assert.equal(shown.criteria[0].state, "partial")
  assert.equal(shown.verified, false)
  f.write("src/one.js", "\nfunction uniqueAlpha() {} // privateBody")
  assert.equal(f.run(["show", id]).sources.length, 0)
  assert.equal(f.run(["refresh", id]).sources[0].line, 2)
  f.write("src/one.js", "function uniqueAlpha() { return 1 }")
  assert.equal(f.run(["refresh", id]).sources.length, 0)
  assert.equal(f.run(["refresh", id, "--task", "uniqueAlpha"]).sources[0].line, 1)
  chmodSync(path, 0o644)
  f.run(["show", id], 2)
  chmodSync(path, 0o600)
  writeFileSync(path, "{}")
  f.run(["show", id], 2)
  f.run(["forget", id])
  f.run(["forget", id])
  assert.ok(!existsSync(path))
  f.run(["show", id], 1)
})

test("branch revalidation, clone isolation, scope and protected state paths", t => {
  const f = setup(t)
  const { id } = f.save()
  f.git("checkout", "-qb", "other")
  assert.equal(f.run(["show", id]).sources.length, 1)
  for (const kind of ["linked", "clone"]) {
    const target = join(f.base, kind)
    if (kind === "linked") f.git("worktree", "add", "--detach", "-q", target)
    else f.git("clone", "-q", f.repo, target)
    f.run(["show", id, "--repo", target], 2)
  }
  f.git("rm", "-q", "--cached", "src/one.js")
  assert.doesNotMatch(JSON.stringify(f.run(["show", id])), /one\.js/)
  f.run(["show", "../" + id], 2)
  f.env.CONTEXT_SCOUT_HOME = join(f.repo, "state")
  f.run(["scout", "--save", "--task", "uniqueBeta"], 2)
  assert.ok(!existsSync(f.env.CONTEXT_SCOUT_HOME))
  f.env.CONTEXT_SCOUT_HOME = join(f.base, "alias")
  symlinkSync(join(f.base, ".context-scout"), f.env.CONTEXT_SCOUT_HOME)
  f.run(["show", id], 2)
})

test("forget cannot delete a valid record belonging to a different checkout", t => {
  const f = setup(t)
  const { id } = f.save()
  const target = join(f.base, "elsewhere")
  f.git("clone", "-q", f.repo, target)
  f.run(["forget", id, "--repo", target], 2)
  assert.equal(f.run(["show", id]).revision, 1)
})
