import "../helpers/session-env.mjs"
import test from "node:test"
import assert from "node:assert/strict"
import { chmodSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { fixture } from "./repo.mjs"
import { scout } from "../../src/context_scout/scout.mjs"

function fakeGit(t, script) {
  const { repo, base } = fixture(t, { "entry.js": "function processOrder() {}" })
  const exe = join(base, "git")
  writeFileSync(exe, "#!/bin/sh\n" + script)
  chmodSync(exe, 0o700)
  const path = process.env.PATH
  process.env.PATH = base + ":" + path
  t.after(() => { process.env.PATH = path })
  return repo
}

test("abort interrupts an active inventory child and discards partial output", async t => {
  const repo = fakeGit(t, 'trap "" TERM; echo partial; sleep 2')
  const start = Date.now()
  const r = await scout({ repo, task: "processOrder", signal: AbortSignal.timeout(100) })
  assert.ok(Date.now() - start < 1500)
  assert.ok(r.partial && r.incomplete.includes("cancelled"))
  assert.deepEqual(r.sources, [])
})

test("the same deadline interrupts history while preserving working file hits", async t => {
  const repo = fakeGit(t, `case "$*" in
    *--show-toplevel*) pwd ;;
    *ls-files*) printf '100644 oid 0\\tentry.js\\000' ;;
    *) trap "" TERM; sleep 2 ;;
  esac`)
  const start = Date.now()
  const r = await scout({ repo, task: "processOrder", history: true, timeoutMs: 500 })
  assert.ok(Date.now() - start < 1600)
  assert.equal(r.sources[0].path, "entry.js")
  assert.ok(r.partial && r.incomplete.includes("deadline"))
  assert.deepEqual(r.commits, [])
})

test("oversized source gives a typed partial without exposing contents", async t => {
  const { repo } = fixture(t, { "big.js": "x".repeat(2097153) })
  const r = await scout({ repo, task: "processOrder" })
  assert.ok(r.partial && r.incomplete.includes("file-bytes"))
})

test("child output overflow kills the producer and returns no partial stream", async () => {
  const { runChild, budget, incomplete } = await import("../../src/context_scout/limits.mjs")
  const resources = budget(3000)
  await assert.rejects(runChild(process.execPath, ["-e", "process.stdout.write('abcdefgh');setInterval(()=>{},1000)"],
    {}, resources, 4))
  assert.deepEqual(incomplete(resources.gaps), ["child-bytes"])
})

test("cancelling at a preview prevents any history probe", async t => {
  const { repo } = fixture(t, { "order.js": "function processOrder() {}" })
  const controller = new AbortController()
  const r = await scout({ repo, task: "processOrder", history: true, signal: controller.signal,
    onPreview() { controller.abort() } })
  assert.equal(r.sources.length, 1)
  assert.deepEqual(r.commits, [])
  assert.deepEqual(r.incomplete, ["cancelled"])
})
