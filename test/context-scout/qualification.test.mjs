import test from "node:test"
import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { clock, day } from "./clock.mjs"
import { guard } from "./guards.mjs"
import { install } from "./pack.mjs"
import { fixture } from "./repo.mjs"

function packed(t, files) {
  const f = fixture(t, files)
  const cli = install(f).bin("context-scout")
  const trip = guard(f)
  const run = (args, { status = 0, env } = {}) => {
    const out = spawnSync(cli, [...args, "--json"], { cwd: f.repo, env: { ...trip.env, ...env }, encoding: "utf8", timeout: 20000 })
    assert.equal(out.status, status, out.stderr || out.stdout)
    return JSON.parse(status ? out.stderr : out.stdout)
  }
  return { ...f, cli, trip, run }
}

test("a mixed monorepo keeps packages, languages and same-named retries apart", t => {
  const f = packed(t, {
    "packages/web/src/retry.js": "export function retryDelivery(job) {\n  return send(job)\n}\n",
    "packages/web/test/retry.test.js": "import { retryDelivery } from '../src/retry.js'\ntest('retry delivery', () => retryDelivery({}))\n",
    "services/mail/retry.py": "def retry_delivery(job):\n    return send(job)\n",
    "services/mail/tests/test_retry.py": "from mail.retry import retry_delivery\n\ndef test_retry_delivery():\n    assert retry_delivery({})\n",
    "services/billing/reviewer.py": "def retry_reviewer(job):\n    return assign(job)\n",
    "libs/go/item.go": "package item\n\nfunc Item() int { return 1 }\n",
    "docs/delivery.md": "# Delivery\n\nA failed delivery is retried.\n",
  })
  const paths = (scope, task = "Where is delivery retried?") => f.run(["scout", "--task", task, "--criterion", "implementation", "--criterion", "verification", ...scope.flatMap(s => ["--scope", s])]).sources.map(s => s.path)
  assert.deepEqual(paths(["packages/web"]).sort(), ["packages/web/src/retry.js", "packages/web/test/retry.test.js"])
  assert.deepEqual(paths(["services/mail"]).sort(), ["services/mail/retry.py", "services/mail/tests/test_retry.py"])
  assert.deepEqual(f.run(["scout", "--task", "retry_delivery"]).sources[0].path, "services/mail/retry.py")
  const all = paths([])
  assert.ok(all.includes("packages/web/src/retry.js") && all.includes("services/mail/retry.py"))
  assert.ok(!all.slice(0, 2).includes("services/billing/reviewer.py"), "an unrelated retry never leads")
  f.trip.verify()
})

test("read, question and age limits stop with a reason and keep the saved answer", t => {
  const f = packed(t, { "src/one.js": "function uniqueAlpha() {}\n", "src/two.js": "function uniqueBeta() {}\n" })
  const limited = f.run(["scout", "--task", "uniqueBeta", "--read-limit", "1"])
  assert.equal(limited.partial, true)
  assert.ok(limited.incomplete.includes("read-limit"))
  const { id } = f.run(["scout", "--task", "uniqueAlpha", "--save"])
  for (let i = 1; i < 12; i++) f.run(["ask", id, "uniqueBeta case" + i])
  assert.match(f.run(["ask", id, "uniqueBeta once more"], { status: 1 }).error, /allowance exhausted/)
  const kept = f.run(["show", id])
  assert.equal(kept.questions.length, 12)
  assert.equal(kept.counts.externalCalls, 0)
  const at = clock(f.base, f.trip.env.NODE_OPTIONS)
  assert.match(f.run(["show", id], { status: 2, env: at(Date.now() + 7 * day + 1000) }).error, /expired/)
  f.trip.verify()
})

test("a rename, a deletion and an unrelated edit change only what they touch", t => {
  const f = packed(t, { "src/one.js": "function uniqueAlpha() {}\n", "src/two.js": "function uniqueBeta() {}\n", "src/other.js": "const unrelated = 1\n" })
  const { id } = f.run(["scout", "--task", "uniqueAlpha", "--save"])
  f.run(["ask", id, "uniqueBeta"])
  const shown = () => f.run(["show", id]).sources.map(s => s.path)
  assert.deepEqual(shown(), ["src/one.js", "src/two.js"])
  f.write("src/other.js", "const unrelated = 2\n")
  assert.deepEqual(shown(), ["src/one.js", "src/two.js"])
  f.git("mv", "src/one.js", "src/moved.js")
  assert.deepEqual(shown(), ["src/two.js"])
  assert.deepEqual(f.run(["refresh", id, "--task", "uniqueAlpha"]).sources.map(s => s.path).sort(), ["src/moved.js", "src/two.js"])
  f.git("rm", "-q", "--cached", "src/two.js")
  assert.deepEqual(shown(), ["src/moved.js"], "a file that is no longer permitted is withheld")
})

test("an interrupted refresh publishes nothing and the next one completes", { skip: process.platform === "win32" }, async t => {
  const f = packed(t, { "src/one.js": "function uniqueAlpha() {}\n" })
  const { id } = f.run(["scout", "--task", "uniqueAlpha", "--save"])
  const record = join(f.base, ".context-scout", id + ".json")
  const before = readFileSync(record, "utf8")
  f.write("src/one.js", "function uniqueAlpha() { return 1 }\n")
  // Hold Git open during the refresh, then interrupt the command.
  const bin = join(f.base, "slow"), reached = join(f.base, "reached")
  mkdirSync(bin)
  writeFileSync(join(bin, "git"), `#!/bin/sh\ntouch "${reached}"\nexec sleep 20\n`, { mode: 0o755 })
  const child = spawn(f.cli, ["refresh", id, "--task", "uniqueAlpha", "--json"], { cwd: f.repo, env: { ...f.trip.env, PATH: bin + ":" + f.trip.env.PATH }, stdio: "ignore" })
  const closed = new Promise(resolve => child.once("close", resolve))
  for (let i = 0; i < 500 && !existsSync(reached); i++) await delay(10)
  assert.ok(existsSync(reached))
  child.kill("SIGINT")
  assert.notEqual(await closed, 0)
  assert.equal(readFileSync(record, "utf8"), before)
  assert.deepEqual(readdirSync(join(f.base, ".context-scout")), [id + ".json"], "no lock or temporary file remains")
  const done = f.run(["refresh", id, "--task", "uniqueAlpha"])
  assert.equal(done.revision, 2)
  assert.equal(done.sources.length, 1)
})
