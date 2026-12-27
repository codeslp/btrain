import "../helpers/session-env.mjs"
import test from "node:test"
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { delimiter, join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { continuity } from "../../src/context_scout/continuity.mjs"
import { createSession } from "../../src/context_scout/mcp/server.mjs"
import { bindPolicy } from "../../src/context_scout/mcp/policy.mjs"
import { cli, setup } from "./continuity.mjs"
import { connect, direct } from "./mcp.mjs"
import { fixture } from "./repo.mjs"

const state = f => { const dir = join(f.base, ".context-scout"); return existsSync(dir) ? readdirSync(dir).sort() : [] }
const begin = (f, args, env = f.env) => spawnSync(process.execPath, [cli, "mcp", ...args], { cwd: f.repo, env, encoding: "utf8", input: "", timeout: 20000 })

test("the server starts only with an explicit checkout and client", t => {
  const f = setup(t)
  mkdirSync(join(f.base, "plain"))
  for (const [args, message] of [
    [[], /--root and --client/], [["--root", f.repo], /--root and --client/], [["--root", f.repo, "--client", " "], /--root and --client/],
    [["--root", join(f.base, "plain"), "--client", "c"], /local Git checkout/], [["--root", join(f.repo, "src"), "--client", "c"], /top folder/],
    [["--root", f.repo, "--client", "c", "--scope", "../x"], /repository-relative/], [["--root", f.repo, "--client", "c", "--audience", "team"], /context-scout/],
  ]) {
    const run = begin(f, args)
    assert.notEqual(run.status, 0, args.join(" "))
    assert.match(run.stderr, message)
    assert.equal(run.stdout, "")
  }
  assert.match(begin(f, ["--root", f.repo, "--client", "c"], { ...f.env, BTRAIN_LANE_LOCKED: "1" }).stderr, /scoped btrain session/)
  assert.equal(begin(f, ["--root", f.repo, "--client", "c"]).status, 0, "a closed input ends the server")
})

test("another client is refused and nothing runs before the handshake", async t => {
  const f = setup(t), server = connect(t, f)
  assert.match((await server.request("tools/list")).error.message, /Initialize first/)
  assert.match((await server.start("intruder")).error.message, /another client/)
  assert.match((await server.request("tools/call", { name: "investigate", arguments: { task: "uniqueAlpha" } })).error.message, /Initialize first/)
  assert.ok((await server.start()).result)
  assert.match((await server.start()).error.message, /another client/, "a second handshake changes nothing")
})

test("without permission to save, no operation can write", async t => {
  const f = setup(t), server = connect(t, f)
  await server.start()
  const { tools } = (await server.request("tools/list")).result
  assert.equal(tools.length, 8)
  assert.equal(tools.some(({ name }) => name === "follow_up"), false)
  assert.equal(JSON.stringify(tools).includes('"save"'), false)
  assert.ok(tools.every(({ annotations }) => annotations.readOnlyHint))
  const { id } = f.save(), before = state(f)
  await assert.rejects(server.report("investigate", { task: "uniqueAlpha", save: true }), /without permission to save/)
  await assert.rejects(server.report("follow_up", { id, question: "uniqueBeta" }), /without permission to save/)
  f.write("src/one.js", "\nfunction uniqueAlpha() {}")
  await server.report("check_freshness", { id })
  assert.deepEqual(state(f), before)
  assert.equal(direct(f, ["show", id]).revision, 1)
  const writer = connect(t, f, ["--allow-save"])
  await writer.start()
  const offered = (await writer.request("tools/list")).result.tools
  assert.equal(offered.length, 9)
  assert.deepEqual(offered.filter(({ annotations }) => !annotations.readOnlyHint).map(({ name }) => name), ["investigate", "follow_up"])
})

test("a request can narrow the scope but never widen it", async t => {
  const f = setup(t), server = connect(t, f, ["--scope", "src", "--allow-save"])
  await server.start()
  const all = await server.report("investigate", { task: "uniqueBeta" })
  assert.deepEqual([all.scope, all.sources.map(({ path }) => path)], [["src"], ["src/two.js"]])
  assert.deepEqual((await server.report("find_implementation", { task: "uniqueBeta", scope: ["src/one.js"] })).sources, [])
  for (const scope of [["."], ["other.js"], ["src", "other.js"], ["srcs"], ["src/../other.js"]]) {
    for (const [name, args] of [["investigate", { task: "uniqueBeta" }], ["investigate", { task: "uniqueBeta", save: true }], ["impact", { base: "HEAD" }]]) {
      await assert.rejects(server.report(name, { ...args, scope }), /wider than|repository-relative/, scope.join())
    }
  }
  await assert.rejects(server.report("impact", { file: "other.js" }), /permitted tracked file/)
  await assert.rejects(server.report("find_tests", { task: "uniqueBeta", scope: [] }), /invalid argument/)
  assert.deepEqual(state(f), [])
})

test("a wider investigation saved from the CLI stays closed", async t => {
  const f = setup(t), server = connect(t, f, ["--scope", "src/one.js", "--allow-save"])
  await server.start()
  const whole = direct(f, ["scout", "--save", "--task", "uniqueBeta"]), folder = f.save()
  const inside = direct(f, ["scout", "--save", "--task", "uniqueAlpha", "--scope", "src/one.js"])
  const missing = (await server.call("list_gaps", { id: "0".repeat(32) })).structuredContent
  for (const { id } of [whole, folder]) {
    for (const [name, args] of [["explain_evidence", {}], ["check_freshness", {}], ["list_gaps", {}], ["follow_up", { question: "uniqueAlpha" }]]) {
      assert.deepEqual((await server.call(name, { id, ...args })).structuredContent, missing, name)
    }
  }
  assert.equal((await server.report("explain_evidence", { id: inside.id })).id, inside.id)
  await assert.rejects(continuity("forget", { id: inside.id, repo: f.repo, permitted: [] }), /cannot forget/)
})

test("unknown operations and arguments are refused before any work", async t => {
  const f = setup(t), server = connect(t, f, ["--allow-save"])
  await server.start()
  const task = "uniqueAlpha"
  for (const [name, args] of [
    ["run", { command: "id" }], ["toString", {}], ["investigate", { task, repo: "/" }], ["investigate", { task, audience: "team" }],
    ["investigate", { task, timeoutMs: 1 }], ["investigate", {}], ["investigate", { task: 1 }], ["investigate", { task: "" }], ["investigate", { task, limit: 21 }],
    ["investigate", { task, limit: 1.5 }], ["investigate", { task, criterion: ["toString"] }], ["investigate", { task, save: "yes" }],
    ["investigate", { task, scope: "src" }], ["investigate", [task]], ["investigate", null], ["impact", { base: "--output=x" }], ["explain_evidence", { id: "../x" }],
    ["explain_evidence", { id: "0".repeat(32), permitted: [] }],
  ]) await assert.rejects(server.report(name, args), /Unknown operation|invalid argument|comparison ref/, name + JSON.stringify(args))
})

test("a replaced or relinked checkout is refused", async t => {
  const f = setup(t), other = fixture(t, { "secret.js": "function uniqueAlpha() {}" }), server = connect(t, f)
  await server.start()
  await server.report("investigate", { task: "uniqueAlpha" })
  renameSync(f.repo, f.repo + "-old")
  for (const replace of [() => symlinkSync(other.repo, f.repo), () => execFileSync("cp", ["-R", other.repo, f.repo]), () => mkdirSync(f.repo)]) {
    replace()
    await assert.rejects(server.report("investigate", { task: "uniqueAlpha" }), /not the one this server was started for/)
    rmSync(f.repo, { recursive: true, force: true })
  }
  renameSync(f.repo + "-old", f.repo)
  await server.report("investigate", { task: "uniqueAlpha" })
  // Without its own Git folder, the checkout would become part of its parent.
  execFileSync("git", ["init", "-q", f.base], { env: f.env })
  renameSync(join(f.repo, ".git"), join(f.base, "moved"))
  await assert.rejects(server.report("investigate", { task: "uniqueAlpha" }), /not the one this server was started for/)
})

// A stand-in for git that acts at one exact step, then runs the real one.
function gitThat(f, step, action) {
  const bin = join(f.base, "bin"), real = execFileSync("which", ["git"], { encoding: "utf8" }).trim()
  mkdirSync(bin, { recursive: true })
  writeFileSync(join(bin, "git"), `#!/bin/sh\ncase " $* " in *" ${step} "*) ${action} ;; esac\nexec '${real}' "$@"\n`, { mode: 0o755 })
  return { ...f.env, PATH: bin + delimiter + f.env.PATH }
}

test("a checkout replaced during a request returns nothing", async t => {
  const f = setup(t), other = fixture(t, { "src/one.js": "function uniqueAlpha() {}\nfunction leaked() {}\n" })
  const env = gitThat(f, "ls-files", `if [ ! -e '${f.repo}-old' ]; then mv '${f.repo}' '${f.repo}-old'; ln -s '${other.repo}' '${f.repo}'; fi`)
  const server = connect(t, f, [], { env })
  await server.start()
  const result = await server.call("investigate", { task: "leaked" })
  assert.ok(existsSync(f.repo + "-old"), "the swap happened during the request")
  assert.deepEqual([result.isError, result.structuredContent.error], [true, "The checkout is not the one this server was started for."])
})

test("a cancelled request returns nothing and saves nothing", async t => {
  const f = setup(t), started = join(f.base, "started")
  const server = connect(t, f, ["--allow-save"], { env: gitThat(f, "ls-files", `if [ ! -e '${started}' ]; then : > '${started}'; sleep 1; fi`) })
  await server.start()
  const save = { name: "investigate", arguments: { task: "uniqueAlpha", save: true } }
  const send = id => server.write({ id, method: "tools/call", params: save })
  const cancel = requestId => server.write({ method: "notifications/cancelled", params: { requestId } })
  send("running"); send("queued"); cancel("queued"); cancel("unknown")
  while (!existsSync(started)) await sleep(5)
  cancel("running")
  const { result } = await server.request("tools/call", { name: "investigate", arguments: { task: "uniqueAlpha" } })
  assert.equal(result.isError, false, "later work still runs")
  assert.deepEqual(server.messages.filter(({ id }) => id === "running" || id === "queued"), [])
  assert.deepEqual(state(f), [])
})

test("closing the session cancels its work, and an ID is used once at a time", async t => {
  const f = setup(t), sent = []
  const session = createSession(await bindPolicy({ root: f.repo, client: "tester" }), message => sent.push(message))
  const receive = message => session.receive(JSON.stringify({ jsonrpc: "2.0", ...message }))
  const search = id => receive({ id, method: "tools/call", params: { name: "investigate", arguments: { task: "uniqueAlpha" } } })
  receive({ id: 0, method: "initialize", params: { clientInfo: { name: "tester" } } })
  search("a"); search("b"); search("a")
  session.close()
  await session.idle()
  assert.deepEqual(sent.slice(1).map(({ id, error }) => [id, error?.message]), [["a", "Duplicate request or too many waiting."]])
})

test("an unexpected failure is reported without its details", async t => {
  const f = setup(t), server = connect(t, f, ["--allow-save"], { env: { ...f.env, CONTEXT_SCOUT_HOME: join(f.base, "missing", "SECRET") } })
  await server.start()
  const result = await server.call("investigate", { task: "uniqueAlpha", save: true })
  assert.deepEqual([result.isError, result.structuredContent.error], [true, "Local discovery failed."])
})

test("malformed messages are answered safely and do not end the session", async t => {
  const f = setup(t), server = connect(t, f)
  await server.start()
  server.child.stdin.write("{broken SECRET\n[]\n\n")
  server.write({ id: null, method: "ping" })
  server.write({ id: 1.5, method: "ping" })
  assert.equal((await server.request("tools/call", [])).error.code, -32602)
  assert.equal((await server.request("resources/list")).error.code, -32601)
  assert.deepEqual((await server.request("ping")).result, {})
  assert.deepEqual(server.messages.filter(({ id }) => id === null).map(({ error }) => error.code), [-32700, -32600, -32600, -32600])
  assert.equal(JSON.stringify(server.messages).includes("SECRET"), false)
  const search = { name: "investigate", arguments: { task: "uniqueAlpha" } }
  const answers = await Promise.all(Array.from({ length: 20 }, (_, i) => server.request("tools/call", search, "f" + i)))
  assert.ok(answers.some(({ error }) => /too many/.test(error?.message)))
  assert.ok(answers.some(({ result }) => result && !result.isError))
  // Too long with and without its line end.
  for (const [end, target] of [["", server], ["\n", connect(t, f)]]) {
    target.child.stdin.write("x".repeat(1024 * 1024 + 1) + end)
    const { code, errors } = await target.closed
    assert.equal(code, 2)
    assert.match(errors, /too long/)
  }
})
