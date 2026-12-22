import test from "node:test"
import assert from "node:assert/strict"
import { appendFileSync, chmodSync, existsSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { claimArgs, createSlackRepo, withDeliveryHeld } from "../helpers/slack-cli-repo.mjs"
import { managed, reviewFields as manual } from "./lane.mjs"

test("local review context is read-only, silent and works in scoped sessions", t => {
  const x = managed(t, { features: "context_scout,slack" })
  x.claim()
  x.ok(["context", "attach", x.save().id, "--lane", "a", "--task", x.task])
  const entries = x.slackEntries()
  const [log, handoff] = [JSON.stringify(x.log()), x.handoff()]
  for (const env of [{}, { BTRAIN_AGENT: "codex", BTRAIN_LANE: "a", BTRAIN_LANE_LOCKED: "1" }, { BTRAIN_AGENT: "codex", BTRAIN_PEER_REVIEW: "1" }]) {
    const { json, code, text } = x.local(env)
    assert.equal(code, 0, text)
    assert.equal(json.receipts[0].question, x.task)
    assert.equal(json.verified, false)
  }
  assert.equal(JSON.stringify(x.log()), log)
  assert.equal(x.handoff(), handoff)
  assert.deepEqual(x.slackEntries(), entries)
  assert.equal(x.log().filter(e => e.type === "context-attached").length, 1)
  assert.notEqual(x.btrain(["review", "context", "--lane", "b", "--local"], { BTRAIN_AGENT: "codex", BTRAIN_LANE: "a", BTRAIN_LANE_LOCKED: "1" }).code, 0)
})

test("attaching queues no Slack entry", t => {
  const x = managed(t, { features: "context_scout,slack" })
  x.claim()
  const before = x.slackEntries()
  x.ok(["context", "attach", x.save().id, "--lane", "a"])
  x.ok(["context", "recheck", "--lane", "a", "--failed", "test/delivery.test.js"])
  assert.deepEqual(x.slackEntries(), before)
})

test("local mode never starts a provider helper", t => {
  const x = managed(t)
  const mark = join(x.base, "called")
  const helper = join(x.base, "helper.sh")
  writeFileSync(helper, "#!/bin/sh\ntouch '" + mark + "'\necho '{}'\n")
  chmodSync(helper, 0o755)
  x.claim()
  x.ok(["context", "attach", x.save().id, "--lane", "a"])
  const out = x.btrain(["review", "context", "--lane", "a", "--local", "--unblocked-helper", helper])
  assert.equal(out.code, 0, out.text)
  assert.equal(existsSync(mark), false)
  const legacy = x.btrain(["review", "context", "--lane", "a", "--unblocked-helper", helper])
  assert.equal(existsSync(mark), true, "the existing command is unchanged: " + legacy.text)
})

test("the feature is off unless its key is true", t => {
  const x = managed(t, { features: "" })
  x.claim()
  for (const args of [["context", "attach", "f".repeat(32), "--lane", "a"], ["review", "context", "--lane", "a", "--local"]]) {
    const out = x.btrain(args)
    assert.notEqual(out.code, 0)
    assert.match(out.text, /context_scout/)
  }
  x.ok(["handoff", "update", "--lane", "a", "--actor", "claude", ...manual])
  assert.doesNotMatch(x.handoff(), /\[scout\]/)
})

test("handoff updates add receipt lines and keep every manual entry", t => {
  const x = managed(t)
  x.claim()
  x.ok(["context", "attach", x.save().id, "--lane", "a", "--task", x.task])
  x.ok(["handoff", "update", "--lane", "a", "--actor", "claude", ...manual])
  x.ok(["handoff", "update", "--lane", "a", "--actor", "claude", "--gap", "Second manual gap"])
  const text = x.handoff()
  for (const line of ["Manual preflight", "Second manual gap", "Manual why", "Manual ask"]) assert.equal(text.split(line).length, 2, line)
  assert.doesNotMatch(text, /- Manual gap/)
  assert.match(text, /\[scout\].*Where is delivery retried/)
  const lines = text.split("\n").filter(line => line.includes("[scout]"))
  assert.equal(new Set(lines).size, lines.length, "no duplicates")
})

test("receipt lines never satisfy the manual review gate", t => {
  const x = managed(t)
  x.claim()
  x.ok(["context", "attach", x.save().id, "--lane", "a"])
  x.write("src/delivery.js", "export function retryDelivery() { return 2 }\n")
  const out = x.btrain(["handoff", "update", "--lane", "a", "--status", "needs-review", "--actor", "claude"])
  assert.notEqual(out.code, 0)
  assert.match(out.text, /Remaining gaps.*Why this was done.*Specific review asks/)
})

test("pre-handoff revisits only criteria whose sources changed", t => {
  const x = managed(t)
  x.claim()
  x.ok(["context", "attach", x.save().id, "--lane", "a"])
  const [before] = x.local().json.receipts
  x.write("src/delivery.js", "export function retryDelivery() { return 2 }\n")
  const { json } = x.local()
  const [after] = json.receipts
  assert.ok(!after.sources.some(s => s.path === "src/delivery.js"), "a changed source is withheld")
  assert.ok(json.gaps.some(gap => /changed/.test(gap)))
  const touched = before.sources.filter(s => s.path === "src/delivery.js").flatMap(s => s.keys)
  assert.deepEqual([...json.revisit].sort(), [...new Set(touched)].sort())
  x.ok(["handoff", "update", "--lane", "a", "--status", "needs-review", "--actor", "claude", "--no-dispatch", ...manual])
  assert.match(x.handoff(), /\[scout\].*revisit/)
})

test("a failure report revisits the criteria that cited the failing file", t => {
  const x = managed(t)
  x.claim()
  const saved = x.save()
  x.ok(["context", "attach", saved.id, "--lane", "a"])
  const [receipt] = x.local().json.receipts
  const file = receipt.sources[0].path
  const keys = receipt.sources.filter(s => s.path === file).flatMap(s => s.keys)
  const out = x.btrain(["context", "recheck", "--lane", "a", "--failed", file])
  assert.equal(out.code, 0, out.text)
  assert.deepEqual([...x.local().json.revisit].sort(), [...new Set(keys)].sort())
  assert.notEqual(x.btrain(["context", "recheck", "--lane", "a", "--failed", file], { BTRAIN_AGENT: "codex" }).code, 0)
  assert.notEqual(x.btrain(["context", "recheck", "--lane", "a", "--failed", "../secret"]).code, 0)
  x.git("rm", "-q", "--cached", file)
  assert.ok(!x.local().text.includes(file), "a path that is no longer permitted stays hidden")
})

test("newly locked files are reported as outside the original scope", t => {
  const x = managed(t)
  x.claim()
  x.ok(["context", "attach", x.save().id, "--lane", "a"])
  x.ok(["handoff", "update", "--lane", "a", "--files", "src/,lib/", "--actor", "claude"])
  assert.ok(x.local().json.gaps.some(gap => /lib\//.test(gap)))
})

test("an invalid claim is refused before provider research starts", t => {
  const x = managed(t, { features: "context_scout,unblocked" })
  const mark = join(x.base, "called")
  const helper = join(x.base, "helper.sh")
  writeFileSync(helper, "#!/bin/sh\ntouch '" + mark + "'\necho '{\"summary\":\"x\",\"sources\":[]}'\n")
  chmodSync(helper, 0o755)
  x.claim()
  const research = ["--unblocked-context", "--unblocked-helper", helper]
  for (const args of [
    ["--lane", "b", "--task", "Retry work a", "--files", "docs/"],
    ["--lane", "a", "--task", "Other", "--files", "docs/"],
    ["--lane", "b", "--task", "Other"],
  ]) {
    const out = x.btrain(["handoff", "claim", "--owner", "claude", "--reviewer", "codex", ...args, ...research])
    assert.notEqual(out.code, 0, args.join(" "))
    assert.equal(existsSync(mark), false, args.join(" "))
  }
  x.ok(["handoff", "claim", "--lane", "b", "--task", "Other", "--files", "docs/", "--owner", "claude", "--reviewer", "codex", ...research])
  assert.equal(existsSync(mark), true)
})

test("local inspection does not deliver waiting Slack entries", async t => {
  const x = await createSlackRepo()
  t.after(() => rmSync(x.root, { recursive: true, force: true }))
  appendFileSync(join(x.repo, ".btrain/project.toml"), "context_scout = true\n")
  await withDeliveryHeld(x, async () => assert.equal((await x.btrain(claimArgs())).code, 0))
  const out = await x.btrain(["review", "context", "--lane", "a", "--local"])
  assert.equal(out.code, 0, out.stderr)
  assert.deepEqual(x.calls(), [])
  await x.btrain(["handoff", "--lane", "a"])
  assert.ok(x.calls().length > 0, "an ordinary command still delivers")
})
