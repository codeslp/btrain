import test from "node:test"
import { EventEmitter } from "node:events"
import { PassThrough } from "node:stream"
import { runClient } from "../scripts/review-route.mjs"
import { randomUUID } from "node:crypto"
import { spawnSync } from "node:child_process"
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import assert from "node:assert/strict"
import { limitReset, planReview, readResult, recordAttempt, switchHold } from "../src/brain_train/review/provider-routing.mjs"

const now = Date.parse("2026-12-17T03:00:00Z")
const later = now + 3600000
const iso = ms => new Date(ms).toISOString()
const claude = { cli: "claude", model: "claude-sonnet-4-6", billing: "subscription", account: "private" }
const cursor = { cli: "cursor", model: "grok-4.7-high-fast", billing: "subscription" }
const routes = [claude, cursor]
const authors = ["openai"]
const overview = { rows: [{ id: "private", provider: "claude", primary_remain: 0, weekly_remain: 0,
  reset_primary: iso(later), reset_weekly: iso(later + 1000), quota_updated_at: iso(now) }] }
const plan = opts => planReview({ routes, authors, now, ...opts })

test("skip only the mapped account and honor both quota windows", () => {
  assert.equal(switchHold(claude, overview, now), later + 1000)
  assert.equal(plan({ overview }).eligible[0].cli, "cursor")
  assert.equal(plan({}).eligible[0].cli, "claude")
  for (const rows of [[], [null], [...overview.rows, ...overview.rows],
    ...[{ provider: "codex" }, { id: "other" }, { quota_updated_at: iso(now + 1) },
      { quota_updated_at: iso(now - 3600000) }, { quota_updated_at: "broken" }]
      .map(change => [{ ...overview.rows[0], ...change }])]) {
    assert.equal(switchHold(claude, { rows }, now), 0)
  }
})

test("deny paid, unknown and author routes and never relax an explicit hold", () => {
  for (const change of [{ billing: "api" }, { cli: "other" }, { model: "gpt-5" }]) {
    assert.throws(() => plan({ routes: [{ ...claude, ...change }] }))
  }
  for (const value of [[], ["unknown"]]) assert.throws(() => plan({ authors: value }))
  assert.deepEqual(plan({ authors: ["xai", "anthropic"] }).eligible, [])
  const held = [{ ...claude, holdUntil: iso(later + 2000) }, cursor]
  assert.equal(plan({ routes: held, overview }).skipped[0].retryAt, later + 2000)
  assert.equal(plan({ routes: held, now: later + 2000 }).eligible[0].cli, "claude")
})

test("local health survives restart, does not leak report text and resets at the boundary", () => {
  const result = readResult(cursor, { code: 1, stderr: "Error: You’ve hit your usage limit", stdout: "" }, now)
  assert.equal(result.outcome, "quota")
  const state = recordAttempt({}, cursor, { ...result, text: "private", retryAt: later }, { now, head: "a".repeat(40), ms: 25 })
  assert.doesNotMatch(JSON.stringify(state), /private|usage limit/)
  assert.equal(plan({ state: JSON.parse(JSON.stringify(state)), authors: ["anthropic"] }).eligible.length, 0)
  assert.equal(plan({ state, authors: ["anthropic"], now: later }).eligible[0].cli, "cursor")
})

test("only the provider channel can establish a limit, never a finding", () => {
  const text = "Error: You’ve hit your usage limit"
  const report = model => JSON.stringify({ type: "result", subtype: "success", result: text, model })
  const label = "Grok 4.7 High Fast\u200b\u200b"
  assert.equal(readResult(cursor, { code: 0, stdout: report(label) }, now).observedModel, cursor.model)
  const init = model => JSON.stringify({ type: "system", subtype: "init", model })
  const stream = model => init(model) + "\n" + report(undefined)
  assert.equal(readResult(cursor, { code: 0, stdout: stream("Grok 4.7 256K High Fast") }, now).observedModel, cursor.model)
  assert.equal(readResult(cursor, { code: 0, stdout: stream("Grok 4.7 256K Low Fast") }, now).outcome, "identity")
  const conflict = readResult(cursor, { code: 0, stdout: report("Grok 4.7 High") }, now)
  assert.equal(conflict.outcome, "identity")
  assert.equal(conflict.observedModel, "Grok 4.7 High")
  const mismatch = readResult(cursor, { code: 0, stdout: report("gpt-5") }, now)
  assert.equal(mismatch.observedModel, "gpt-5")
  assert.equal(readResult(cursor, { code: 0, stdout: report("private prose") }, now).observedModel, null)
  assert.ok(conflict.retryAt > now)
  const result = readResult(cursor, { code: 0, stdout: report(undefined) }, now)
  assert.equal(result.outcome, "report")
  assert.equal(result.observedModel, null)
  assert.equal(readResult(cursor, { code: 0, stdout: report("gpt-5") }, now).outcome, "identity")
  assert.equal(readResult(cursor, { code: 1, stdout: text }, now).outcome, "failure")
  assert.equal(readResult(claude, { code: 1, stderr: "Not logged in · Please run /login" }, now).outcome, "auth")
  assert.equal(readResult(claude, { code: 1, stderr: "HTTP 503 Service Unavailable" }, now).outcome, "outage")
  assert.equal(readResult(claude, { code: 0, stdout: "" }, now).outcome, "failure")
})

test("Claude session reset uses the reported time zone, including the next midnight", () => {
  const limit = "You've hit your session limit · resets 12am (America/Chicago)"
  const result = readResult(claude, { code: 1, stdout: JSON.stringify({
    type: "result", is_error: true, result: limit,
  }) }, now)
  assert.equal(result.retryAt, Date.parse("2026-12-17T06:00:00Z"))
  assert.equal(readResult(claude, { code: 1, stdout: limit }, now).outcome, "failure")
  assert.equal(readResult(claude, { code: null, uncertain: true }, now).outcome, "uncertain")
})

test("Claude weekly reset uses its date, the year end and the reported time zone", () => {
  const reset = (text, at) => limitReset("You've hit your weekly limit · resets " + text, Date.parse(at))
  assert.equal(reset("Dec 21 at 7pm (America/Chicago)", "2026-12-17T03:00:00Z"), Date.parse("2026-12-22T01:00:00Z"))
  assert.equal(reset("7pm (America/Chicago)", "2026-12-21T03:00:00Z"), Date.parse("2026-12-22T01:00:00Z"))
  assert.equal(reset("Jan 2 at 9:30am (America/Chicago)", "2026-12-28T00:00:00Z"), Date.parse("2027-01-02T15:30:00Z"))
  assert.equal(reset("Mar 9 at 7pm (America/Chicago)", "2026-03-07T12:00:00Z"), Date.parse("2026-03-10T00:00:00Z"))
  for (const text of ["Jun 21 at 7pm (America/Chicago)", "Dec 21 at 7pm (Nowhere/None)", "soon"]) {
    assert.equal(reset(text, "2026-12-17T03:00:00Z"), null, text)
  }
  const result = readResult(claude, { code: 1, stderr: "You've hit your weekly limit · resets Dec 21 at 7pm (America/Chicago)" }, now)
  assert.equal(result.outcome, "quota")
  assert.equal(result.retryAt, Date.parse("2026-12-22T01:00:00Z"))
})

test("CLI performs one isolated fallback, persists recovery and never inherits API variables", t => {
  const cwd = mkdtempSync(path.join(tmpdir(), "review-router-"))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const dir = path.join(cwd, ".btrain", "review-routing")
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const policy = path.join(dir, "subscriptions.json")
  const install = (name, body) => writeFileSync(path.join(cwd, name),
    "#!" + process.execPath + "\n" + body, { mode: 0o700 })
  const call = (cmd, args) => spawnSync(cmd, args, { cwd, encoding: "utf8",
    env: { HOME: cwd, PATH: cwd + path.delimiter + process.env.PATH,
      OPENAI_API_KEY: randomUUID(), ANTHROPIC_BASE_URL: "sentinel", BTRAIN_AGENT: "sentinel" } })
  const git = (...args) => {
    const ret = call("git", args)
    assert.equal(ret.status, 0, ret.stderr)
    return ret.stdout.trim()
  }
  git("init", "-q")
  const commit = () => git("-c", "user.email=test@example.invalid", "-c", "user.name=writer", "commit", "--allow-empty", "-qm", "fixture")
  commit()
  const base = git("rev-parse", "HEAD")
  writeFileSync(path.join(cwd, "included"), "review-this")
  writeFileSync(path.join(cwd, "unrelated"), "hidden-data")
  git("add", "included", "unrelated")
  commit()
  const head = git("rev-parse", "HEAD")
  const script = fileURLToPath(new URL("../scripts/review-route.mjs", import.meta.url))
  const invoke = (...args) => spawnSync(process.execPath, [script, ...args], { cwd, encoding: "utf8",
    env: { HOME: cwd, PATH: cwd + path.delimiter + process.env.PATH, GIT_DIR: "/wrong-repository", USER: "untrusted-parent",
      OPENAI_API_KEY: randomUUID(), ANTHROPIC_BASE_URL: "sentinel", BTRAIN_AGENT: "sentinel" } })
  const run = () => invoke("run", base, head, "openai", "included")
  assert.notEqual(run().status, 0)
  writeFileSync(policy, JSON.stringify(routes), { mode: 0o600 })
  const auth = 'if (process.argv[2] === "auth") { console.log(JSON.stringify({loggedIn:true,authMethod:"claude.ai",apiProvider:"firstParty",subscriptionType:"max"})); process.exit(0) }'
  const nativeUser = `
    if (process.env.USER !== require("node:os").userInfo().username ||
        process.env.OPENAI_API_KEY || process.env.ANTHROPIC_BASE_URL || process.env.BTRAIN_AGENT ||
        process.env.GIT_DIR) process.exit(1)
  `
  install("claude", nativeUser + auth + ';console.error("HTTP 503 Service Unavailable"); process.exit(1)')
  install("agent", `
    if (process.env.USER) process.exit(1)
    if (process.argv[2] === "status") {
      console.log(JSON.stringify({status:"authenticated",isAuthenticated:true,hasAccessToken:true,hasRefreshToken:true}))
      process.exit(0)
    }
    const fs = require("node:fs")
    const patch = fs.readFileSync("review.patch", "utf8")
    const args = process.argv.slice(2)
    if (process.env.OPENAI_API_KEY || process.env.ANTHROPIC_BASE_URL || process.env.BTRAIN_AGENT ||
        !patch.includes("review-this") || patch.includes("hidden-data") || fs.existsSync(".git") ||
        !args.includes("ask") || !args.includes("enabled") || !args.includes("grok-4.7-high-fast")) process.exit(1)
    console.log(JSON.stringify({type:"result",subtype:"success",model:"grok-4.7-high-fast",result:"private finding"}))
  `)
  const first = run()
  assert.equal(first.status, 0, first.stderr)
  assert.equal(JSON.parse(first.stdout).report, "private finding")
  assert.equal(JSON.parse(first.stdout).attemptMaxMs, 45 * 60000)
  writeFileSync(path.join(cwd, ".btrain", "project.toml"), '[review]\nattempt_max = "22m"\n')
  assert.equal(JSON.parse(invoke("plan", "openai").stdout).attemptMaxMs, 22 * 60000)
  const statePath = path.join(dir, "health.json")
  const health = readFileSync(statePath, "utf8")
  assert.doesNotMatch(health, /private|review-this|sentinel/)
  const state = JSON.parse(health)
  assert.equal(state.claude.outcome, "outage")
  assert.equal(state.cursor.observedModel, cursor.model)
  assert.equal(JSON.parse(invoke("plan", "openai").stdout).eligible[0].cli, "cursor")
  state.claude.retryAt = 0
  writeFileSync(statePath, JSON.stringify(state))
  assert.equal(JSON.parse(invoke("plan", "openai").stdout).eligible[0].cli, "claude")
  assert.notEqual(invoke("run", base, base, "openai", "included").status, 0)
  assert.notEqual(invoke("run", base, head, "openai", ":/").status, 0)
  assert.equal(existsSync(path.join(dir, "active")), false)
  install("claude", 'console.log(JSON.stringify({type:"result",subtype:"success",result:"wrong identity"}))')
  const denied = JSON.parse(run().stdout)
  assert.equal(denied.attempts[0].outcome, "auth")
  assert.equal(denied.attemptMaxMs, 22 * 60000)
  assert.equal(denied.report, "private finding")
  assert.equal(JSON.parse(invoke("status").stdout).history.length, 4)
  writeFileSync(statePath, JSON.stringify(state))
  install("claude", `
    if (process.argv[2] !== "auth") process.exit(2)
    console.log(JSON.stringify({loggedIn:false, authMethod:"none", apiProvider:"firstParty"}))
    process.exit(1)
  `)
  const signedOut = JSON.parse(run().stdout)
  assert.equal(signedOut.attempts[0].outcome, "auth")
  assert.equal(signedOut.attempts[0].retryAt - signedOut.attempts[0].finishedAt, 15 * 60000)
  assert.equal(signedOut.report, "private finding")
  writeFileSync(statePath, JSON.stringify(state))
  // A failed probe cannot authorize the client, even if the JSON looks valid.
  install("claude", auth.replace("exit(0)", "exit(1)") +
    ';console.log(JSON.stringify({type:"result",subtype:"success",result:"wrong route"}))')
  const failedProbe = JSON.parse(run().stdout)
  assert.equal(failedProbe.attempts[0].outcome, "failure")
  assert.equal(failedProbe.report, "private finding")
  writeFileSync(statePath, JSON.stringify(state))
  install("claude", auth + ';console.log(JSON.stringify({type:"result",subtype:"success",result:"unexpected",model:"gpt-5"}))')
  const mismatch = run()
  assert.equal(mismatch.status, 2)
  assert.equal(JSON.parse(mismatch.stdout).attempts.length, 1)
  assert.doesNotMatch(mismatch.stdout, /unexpected/)
  writeFileSync(statePath, JSON.stringify(state))
  // The operator removes Cursor from the subscription list during attempt one.
  install("claude", auth + ';require("node:fs").writeFileSync(' + JSON.stringify(policy) + ', ' +
    JSON.stringify(JSON.stringify([claude])) + '); process.exit(1)')
  assert.equal(JSON.parse(run().stdout).attempts.length, 1)
  writeFileSync(policy, JSON.stringify(routes))
  writeFileSync(statePath, JSON.stringify(state))
  install("claude", "process.kill(process.pid, 'SIGTERM')")
  const uncertain = run()
  assert.equal(uncertain.status, 2)
  assert.equal(JSON.parse(uncertain.stdout).attempts[0].outcome, "uncertain")
  assert.equal(JSON.parse(uncertain.stdout).attempts.length, 1)
  assert.equal(existsSync(path.join(dir, "active")), true)
  rmSync(path.join(dir, "active"), { recursive: true })
  writeFileSync(statePath, JSON.stringify(state))
  install("claude", auth + `;
    const child = require("node:child_process").spawn(process.execPath,
      ["-e", "setTimeout(()=>{}, 8000)"], {stdio:"ignore"})
    child.unref()
    process.exit(1)
  `)
  const orphan = run()
  assert.equal(orphan.status, 2)
  assert.equal(JSON.parse(orphan.stdout).attempts[0].outcome, "uncertain")
  assert.equal(JSON.parse(orphan.stdout).attempts.length, 1)
  assert.notEqual(run().status, 0)
  assert.equal(existsSync(path.join(dir, "active")), true)
})

test("a missing subscription CLI closes without a worker or a cooldown", async () => {
  const result = await runClient(path.join(tmpdir(), randomUUID()), [], {}, 2000)
  assert.equal(result.error?.code, "ENOENT")
  assert.ok(!result.uncertain)
})

test("a completed report waits for short-lived workers even when the pipes close first", async t => {
  const dir = mkdtempSync(path.join(tmpdir(), "review-drain-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  for (const stdio of ["ignore", "inherit"]) {
    const worker = 'setTimeout(() => require("node:fs").writeFileSync("finished", "yes"), 150)'
    const leader = `
      const worker = require("node:child_process").spawn(process.execPath,
        ["-e", ${JSON.stringify(worker)}], { stdio: "${stdio}" })
      worker.unref()
      require("node:fs").writeSync(1, "complete")
    `
    const result = await runClient(process.execPath, ["-e", leader], { cwd: dir }, 10000)
    assert.equal(result.status, 0)
    assert.equal(result.stdout, "complete")
    assert.ok(!result.uncertain, stdio)
    assert.equal(readFileSync(path.join(dir, "finished"), "utf8"), "yes")
    rmSync(path.join(dir, "finished"))
  }
})

test("an unconfirmed kill settles even without close, and an exited client may flush", async () => {
  const stub = () => Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), unref() {},
  })
  const child = stub()
  const bound = new Promise(resolve => setTimeout(() => resolve(null), 250))
  const failed = await Promise.race([runClient("fake", [], {}, 10, "", () => child), bound])
  assert.equal(failed?.uncertain, true)
  const flushing = stub()
  const result = runClient("fake", [], {}, 10, "", () => flushing)
  flushing.emit("exit", 0, null)
  await new Promise(resolve => setTimeout(resolve, 30))
  flushing.stdout.write("flushed")
  flushing.emit("close")
  assert.equal((await result).stdout, "flushed")
})

test("do not cool a route for unsourced wording or retry an uncertain client immediately", () => {
  assert.ok(readResult(cursor, { code: null }, now).retryAt > now)
  assert.equal(readResult(claude, { code: 1, stderr: "Not logged in to the test app" }, now).outcome, "failure")
  const during = Date.parse("2026-12-17T06:00:23Z")
  const result = readResult(claude, { code: 1, stderr: "You've hit your session limit · resets 12am (America/Chicago)" }, during)
  assert.ok(result.retryAt <= during + 60000)
})

test("Cursor display metadata agrees with other pinned Grok identifiers", () => {
  const route = { ...cursor, model: "grok-4.7-high" }
  const stdout = JSON.stringify({ type: "result", subtype: "success", model: "Grok 4.7 High", result: "ok" })
  assert.equal(readResult(route, { code: 0, stdout }, now).observedModel, route.model)
})

test("only sourced Claude exit signals and explicit HTTP status pause a subscription", () => {
  const session = "You've hit your session limit · resets 12am (America/Chicago)"
  assert.equal(readResult(claude, { code: 2, stderr: session }, now).outcome, "failure")
  const quota = readResult(claude, { code: 1, stderr: "HTTP 429 Too Many Requests" }, now)
  assert.equal(quota.outcome, "quota")
  assert.equal(quota.retryAt, now + 15 * 60000)
  assert.equal(readResult(claude, { code: 1, stderr: "example HTTP 429" }, now).outcome, "failure")
})

test("replaying a health record does not count it twice, a new attempt on the same head counts", () => {
  const result = readResult(cursor, { code: 1 }, now)
  const stamp = { now, head: "b".repeat(40), ms: 25, attemptId: randomUUID() }
  const first = recordAttempt({}, cursor, result, stamp)
  const again = recordAttempt(JSON.parse(JSON.stringify(first)), cursor, result, stamp)
  assert.deepEqual(again, first)
  const next = recordAttempt(again, cursor, result, { ...stamp, attemptId: randomUUID() })
  assert.equal(next.cursor.counts.failure, 2)
  assert.equal(next.cursor.totalMs, 50)
})
