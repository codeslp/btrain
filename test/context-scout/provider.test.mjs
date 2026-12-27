import "../helpers/session-env.mjs"
import test from "node:test"
import assert from "node:assert/strict"
import { execFileSync, spawn, spawnSync } from "node:child_process"
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { ledger } from "../../src/brain_train/context/budget.mjs"
import { dispatch, feedbackPair, refusal } from "../../src/brain_train/context/dispatch.mjs"
import { runUnblockedResearch } from "../../src/brain_train/unblocked/context.mjs"
import { btrainCli, managed } from "./lane.mjs"
import { answer, hour, provider, tripwire } from "./provider.mjs"

const hit = tripwire()
test.after(() => assert.equal(existsSync(hit), false, "a test reached for a provider CLI"))
const helper = resolve(".claude/scripts/unblocked-context.sh")
const jq = spawnSync("jq", ["--version"]).status === 0

// Run the real helper against a stand-in CLI that prints a fixed answer.
async function reply(x, text, code = 0) {
  const bin = join(x.dir, "bin")
  mkdirSync(bin, { recursive: true })
  writeFileSync(join(bin, "answer"), text)
  writeFileSync(join(bin, "unblocked"), `#!/bin/sh\ncat '${join(bin, "answer")}'\necho 'private stderr text' >&2\nexit ${code}\n`, { mode: 0o755 })
  const original = process.env.PATH
  process.env.PATH = bin + ":" + original
  try { return await runUnblockedResearch(x.dir, { query: "q", helperPath: helper }) }
  finally { process.env.PATH = original }
}

test("the helper keeps a safe category and drops the provider's own words", { skip: !jq && "jq is not installed" }, async t => {
  const x = await provider(t)
  const secret = "Acme account 4417 is over its quota"
  for (const [body, code, availability, coverage] of [
    [{ summary: "Found", sources: [{ title: "A" }] }, 0, "available", "answered"],
    [{ summary: "Found", sources: [{ title: "A" }], partial: true }, 0, "available", "partial"],
    [{ summary: "", sources: [{ title: "A" }] }, 0, "available", "leads"],
    [{ summary: "", sources: [] }, 0, "available", "no-matches"],
    [{ summary: "The PR says QUOTA_EXCEEDED: " + secret, sources: [] }, 0, "available", "answered"],
    [{ error: "UNAUTHENTICATED", message: secret }, 1, "authentication", "unknown"],
    [{ error: "SUBSCRIPTION_REQUIRED", message: secret }, 1, "subscription", "unknown"],
    [{ error: "QUOTA_EXCEEDED", message: secret, resetAt: "2027-02-01T00:00:00Z" }, 1, "quota", "unknown"],
    [{ error: "SERVICE_UNAVAILABLE", message: secret }, 1, "outage", "unknown"],
    [{ error: "Quota exceeded: QUOTA_EXCEEDED", message: secret }, 1, "unknown", "unknown"],
    [{ error: { code: "QUOTA_EXCEEDED" }, message: secret }, 1, "unknown", "unknown"],
    [{ error: "ACME_INTERNAL_4417" }, 1, "unknown", "unknown"],
    [{ unexpected: secret }, 0, "malformed", "unknown"],
    [secret, 0, "malformed", "unknown"],
    ["", 1, "unknown", "unknown"],
  ]) {
    const result = await reply(x, typeof body === "string" ? body : JSON.stringify(body), code)
    const label = JSON.stringify(body)
    assert.deepEqual([result.availability, result.coverage], [availability, coverage], label)
    if (availability !== "available") assert.doesNotMatch(JSON.stringify(result), /Acme|4417|private stderr/i, label)
    assert.equal(result.resetAt, availability === "quota" ? Date.UTC(2027, 1, 1) : undefined, label)
  }
})

test("a reset time that is not a date is dropped", { skip: !jq && "jq is not installed" }, async t => {
  const x = await provider(t)
  for (const resetAt of ["soon", 5, null, "2027-99-99T00:00:00Z"]) {
    const result = await reply(x, JSON.stringify({ error: "QUOTA_EXCEEDED", resetAt }), 1)
    assert.deepEqual([result.availability, result.resetAt], ["quota", undefined], String(resetAt))
  }
})

test("a crashing helper reports a category, never its error stream", async t => {
  const x = await provider(t), broken = join(x.dir, "broken.sh")
  writeFileSync(broken, "#!/bin/sh\necho 'token for Acme refused' >&2\nexit 3\n", { mode: 0o755 })
  const result = await runUnblockedResearch(x.dir, { query: "q", helperPath: broken })
  assert.deepEqual([result.availability, result.skippedReason], ["unknown", "unblocked helper failed"])
})

test("each repository keeps its own coverage while the service stays available", async t => {
  const x = await provider(t)
  for (const [project, coverage] of [["working", "answered"], ["empty", "no-matches"], ["citations", "leads"], ["absent", "not-covered"]]) {
    x.reply = () => ({ ...answer, coverage })
    const scope = x.scope({ project })
    assert.equal((await x.ask("q", { scope })).coverage, coverage)
    assert.deepEqual([x.status({ project }).service, x.status({ project }).coverage], ["available", coverage])
  }
  assert.equal(x.status({ project: "never asked" }).coverage, "unknown", "one repository says nothing about another")
  assert.equal(x.status({ project: "empty" }).lastUseful, "unknown", "an empty answer is not a useful one")
})

test("protected text is withheld without being repeated", async t => {
  const x = await provider(t, { withhold: ["Project Falcon"] })
  for (const query of ["why does config/.env load", "read secrets/prod.yaml", "rotate id_rsa", "server.pem expiry", "password: hunter2", "ask pat@example.com",
    "/Users/someone/repo/a.js", "ghp_" + "a".repeat(36), "history of project falcon", "", "a\nb", "x".repeat(2001)]) {
    const result = await x.ask(query)
    assert.deepEqual(result, { status: "gap", reason: "request withheld for review" }, query)
  }
  for (const query of ["Where is a failed delivery retried?", "src/delivery.js retry policy", "build the token refresh queue"]) {
    assert.equal(refusal(x.policy(), { operation: "research", query }), "", query)
  }
  assert.equal(refusal(x.policy(), { operation: "search-messages", query: "q" }), "operation not permitted")
  assert.deepEqual(x.calls, [])
  assert.equal(x.store.read().entries.length, 0)
})

test("the store holds no question, and only its owner can read it", async t => {
  const x = await provider(t)
  await x.ask("Where is a failed delivery retried?")
  const file = join(x.dir, "store/ledger.json")
  assert.doesNotMatch(readFileSync(file, "utf8"), /failed delivery/)
  execFileSync("chmod", ["644", file])
  await assert.rejects(x.ask("other"), /accounting is unavailable/)
})

test("simultaneous equal requests share one call and one answer", async t => {
  const x = await provider(t)
  let open
  x.reply = () => new Promise(done => { open = () => done(answer) })
  // Either one can reserve first. The other lets the answer through while it waits.
  const wait = async () => { open?.(); await new Promise(setImmediate) }
  const results = await Promise.all([x.ask("q", { wait }), x.ask("q", { wait })])
  assert.equal(x.calls.length, 1)
  assert.deepEqual(results.map(result => [result.status, result.summary]), [["ok", "Prior decision"], ["ok", "Prior decision"]])
  assert.deepEqual(results.map(result => result.shared).sort(), [false, true])
  const pair = await dispatch([{ operation: "research", query: "z" }, { operation: "research", query: "z" }], x.options({ send: async () => { x.calls.push("z"); return answer } }))
  assert.deepEqual([x.calls.length, pair.length, pair[1].status], [2, 2, "ok"])
})

test("an answer is trimmed to its permitted fields, and an odd entry is dropped", async t => {
  const x = await provider(t)
  const source = { title: "A", url: "https://example.invalid/a", sourceType: "doc" }
  x.reply = () => ({ ...answer, summary: "s".repeat(5000), sources: [null, ...Array(30).fill({ ...source, body: "private passage" })] })
  const result = await x.ask("q")
  assert.deepEqual([result.status, result.summary.length, result.sources.length, result.sources[0]], ["ok", 4000, 20, source])
})

test("a very large answer is returned once and charged once", async t => {
  const x = await provider(t, { max_charge: "0.5", monthly_spend: "5" })
  x.reply = () => ({ ...answer, charge: 0.2, sources: Array(20).fill({ title: "t".repeat(500_000), url: "https://example.invalid/a", sourceType: "doc" }) })
  assert.equal((await x.ask("q")).status, "ok")
  assert.deepEqual(x.store.read().entries.map(({ charge, state }) => [charge, state]), [[200_000, "settled"]])
  assert.equal(x.calls.length, 1)
})

test("another project, investigation, policy or a later day does not inherit an answer", async t => {
  const x = await provider(t)
  await x.ask("q")
  assert.equal((await x.ask("q")).shared, true)
  for (const scope of [{ project: "two" }, { investigation: "other" }]) assert.equal((await x.ask("q", { scope: x.scope(scope) })).shared, false)
  x.config.context_provider.share_paths = true
  assert.equal((await x.ask("q")).shared, false)
  x.at += 24 * hour
  assert.equal((await x.ask("q")).shared, false)
  assert.equal(x.calls.length, 5)
})

test("a withdrawal or rollback stops queued work and withholds a finished answer", async t => {
  const x = await provider(t)
  // After the reservation, before sending.
  const permitted = [true, false]
  assert.deepEqual(await x.ask("q", { authorize: async () => permitted.shift() }), { status: "gap", reason: "permission withdrawn" })
  const policies = [x.policy(), x.policy(), { ...x.policy(), connected: false }]
  assert.deepEqual(await x.ask("q", { readPolicy: async () => policies.shift() }), { status: "gap", reason: "disabled" })
  const edited = [x.policy(), x.policy(), { ...x.policy(), revision: "new" }]
  assert.deepEqual(await x.ask("q", { readPolicy: async () => edited.shift() }), { status: "gap", reason: "settings changed" })
  assert.deepEqual([x.calls, x.store.read().entries], [[], []], "nothing was sent or charged")
  // While the call is running, and later for a shared answer.
  x.reply = () => { x.permitted = false; return answer }
  assert.equal((await x.ask("q")).reason, "permission withdrawn")
  assert.equal((await x.ask("q")).reason, "permission withdrawn")
  assert.equal(x.calls.length, 1)
  x.permitted = true
  assert.equal((await x.ask("q")).shared, true)
})

test("the feedback pair uses one round and is sent together or not at all", async t => {
  const x = await provider(t, { tier: "targeted", operations: ["research", "query-issues", "search-messages"] })
  const pair = await dispatch(feedbackPair("Export fails"), x.options())
  assert.deepEqual(pair.map(({ status }) => status), ["ok", "ok"])
  assert.equal(new Set(x.store.read().entries.map(entry => entry.round)).size, 1)
  assert.equal((await x.ask("a new lead")).reason, "call limit")
  const scope = x.scope({ investigation: "second" })
  await x.ask("generic", { scope })
  assert.deepEqual((await dispatch(feedbackPair("Import fails"), x.options({ scope }))).map(({ reason }) => reason), ["call limit", "call limit"])
  assert.equal(x.calls.length, 3)
})

// --- through btrain ---------------------------------------------------------

async function connected(t, { settings = "monthly_calls = 10", store = true, features = "context_scout,unblocked" } = {}) {
  const x = managed(t, { features })
  appendFileSync(join(x.repo, ".btrain/project.toml"), `\n[context_provider]\nmode = "connected"\n${settings}\n`)
  const mark = join(x.base, "asked"), fake = join(x.base, "helper.sh")
  writeFileSync(fake, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${mark}'\nsleep 0.3\necho '{"summary":"Prior decision","sources":[]}'\n`, { mode: 0o755 })
  if (store) await ledger(join(x.env.BRAIN_TRAIN_HOME, "context-provider")).create()
  const asked = () => existsSync(mark) ? readFileSync(mark, "utf8").trim().split("\n") : []
  const claim = (task = "Retry work a", files = "src/") => x.ok(["handoff", "claim", "--lane", "a", "--task", task, "--owner", "claude", "--reviewer", "codex",
    "--files", files, "--base", "HEAD", "--unblocked-context", "--unblocked-helper", fake])
  const args = ["review", "context", "--lane", "a", "--format", "json", "--unblocked-helper", fake]
  const review = (agent = "codex") => JSON.parse(x.btrain(args, { BTRAIN_AGENT: agent }).stdout)
  return { ...x, fake, asked, claim, review, args }
}

test("a claim and its reviewer share one accounted request", async t => {
  const x = await connected(t)
  x.claim()
  assert.match(x.handoff(), /Claim-time Unblocked context: Prior decision/)
  const view = x.review()
  assert.deepEqual([view.status, view.shared, view.provider.remaining.calls, view.provider.remaining.monthlyCalls], ["ok", true, 1, 9])
  assert.deepEqual(x.asked(), ["research Retry work a --effort low --limit 5"], "one call, without the locked paths")
  assert.equal(view.query, "Retry work a", "the reviewer sees the text that was sent")
  assert.match(x.ok(["review", "context", "--lane", "a", "--unblocked-helper", x.fake]), /coverage here: answered/)
  assert.match(x.review("gemini").skippedReason, /permission withdrawn/, "another agent sees nothing")
  assert.equal(x.asked().length, 1)
})

test("an agent cannot spend on another owner's claim", async t => {
  const x = await connected(t)
  x.btrain(["handoff", "claim", "--lane", "a", "--task", "Retry work a", "--owner", "claude", "--reviewer", "codex", "--files", "src/", "--base", "HEAD",
    "--unblocked-context", "--unblocked-helper", x.fake], { BTRAIN_AGENT: "gemini" })
  assert.deepEqual(x.asked(), [])
})

test("an answer is withheld when the lane's task changed while it was fetched", async t => {
  const x = await connected(t)
  x.ok(["handoff", "claim", "--lane", "a", "--task", "Retry work a", "--owner", "claude", "--reviewer", "codex", "--files", "src/", "--base", "HEAD"])
  writeFileSync(x.fake, `#!/bin/sh\nBTRAIN_AGENT=claude '${process.execPath}' '${btrainCli}' handoff update --lane a --actor claude --task 'Other work' >/dev/null 2>&1\necho '{"summary":"Prior decision","sources":[]}'\n`)
  const view = x.review()
  assert.match(x.handoff(), /Other work/)
  assert.deepEqual([view.summary, /permission withdrawn/.test(view.skippedReason)], ["", true], JSON.stringify(view))
})

test("reviewers in separate processes ask once", async t => {
  const x = await connected(t)
  x.ok(["handoff", "claim", "--lane", "a", "--task", "Retry work a", "--owner", "claude", "--reviewer", "codex", "--files", "src/", "--base", "HEAD"])
  const runs = await Promise.all(["claude", "codex", "claude", "codex"].map(agent => new Promise((done, fail) => {
    const child = spawn(process.execPath, [btrainCli, ...x.args], { cwd: x.repo, env: { ...x.env, BTRAIN_AGENT: agent } })
    let out = ""
    child.stdout.on("data", chunk => { out += chunk })
    child.on("error", fail).on("close", () => done(JSON.parse(out)))
  })))
  assert.deepEqual(runs.map(run => run.summary), Array(4).fill("Prior decision"), JSON.stringify(runs))
  assert.equal(x.asked().length, 1)
})

test("nothing is sent without the store, the features, clear settings or a permitted task", async t => {
  for (const [options, task, reason] of [
    [{ store: false }, "Retry work a", /accounting is unavailable/], [{ features: "context_scout" }, null, /disabled/], [{ features: "unblocked" }, "Retry work a", /disabled/],
    [{ settings: "monthly_calls = lots" }, "Retry work a", /disabled/], [{ settings: "" }, "Retry work a", /monthly call limit/],
    [{ settings: "monthly_calls = 5\nmonthly_spend = 0" }, "Retry work a", /cost cannot be bounded/],
    [{}, "Rotate secrets/prod.yaml", /withheld for review/], [{}, "Triage feedback about export", /kept for the issue and message/],
  ]) {
    const x = await connected(t, options)
    if (task) {
      x.claim(task)
      assert.match(x.handoff(), reason)
    } else {
      x.ok(["handoff", "claim", "--lane", "a", "--task", "Retry work a", "--owner", "claude", "--reviewer", "codex", "--files", "src/", "--base", "HEAD"])
      assert.match(x.review().skippedReason, reason)
    }
    assert.deepEqual(x.asked(), [], String(reason))
    if (options.store === false) assert.equal(readdirSync(x.env.BRAIN_TRAIN_HOME).includes("context-provider"), false, "a request never creates the store")
  }
})
