// Spec 029 FR-042-FR-045: updates to the owner, and direction from the owner only.
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import fs from "node:fs/promises"
import path from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { describeCharter, readCharter, readConfirmedCharter } from "../src/brain_train/factory/charter.mjs"
import { appendEvent, readLedger } from "../src/brain_train/factory/ledger.mjs"
import { createSlackLink, eventMessage, needsSlackLink, parseCommand, readProposal, readSlackState, slackProblem } from "../src/brain_train/factory/slack.mjs"
import { runTick } from "../src/brain_train/factory/tick.mjs"
import { writeJsonAtomic } from "../src/brain_train/slack/outbox.mjs"
import { createFakeSlack, fakeSlackProcessEnv, FAKE_BOT_USER_ID } from "./helpers/fake-slack.mjs"
import { factoryRun } from "./helpers/factory-run.mjs"

const CHANNEL = "C0000FAKE", OTHER = "C1111FAKE", OWNER = "U0000OWNER", TOKEN = "fake-token"
const features = ["one", "two-b"]

describe("Slack commands", () => {
  it("runs only a whole, exact command", () => {
    const parse = (text) => parseCommand(text, { features })
    assert.deepEqual(parse("Accept"), { action: "accept", feature: "", note: "" })
    assert.deepEqual(parse("reject two-b"), { action: "reject", feature: "two-b", note: "" })
    assert.deepEqual(parse("continue one: use\nthe old name"), { action: "continue", feature: "one", note: "use\nthe old name" })
    assert.deepEqual(parse("note: keep it small"), { action: "note", feature: "", note: "keep it small" })
    assert.deepEqual(parse("`pause`"), { action: "pause" })
    for (const text of ["accept it but rename it", "accept it", "please stop", "stop the music", "pause?", "continue with the plan", "note:", "", "accept other-feature", "don't accept"]) assert.equal(parse(text), null, text)
  })

  it("takes a proposal from the model only in the same grammar", () => {
    assert.deepEqual(readProposal("Sure.\nPROPOSE: accept one", features), { text: "Sure.", command: { action: "accept", feature: "one", note: "" } })
    for (const reply of ["PROPOSE: accept nine", "PROPOSE: merge one", "PROPOSE: yes", "PROPOSE: accept", "I propose: accept one"]) assert.equal(readProposal(reply, features).command, null, reply)
  })

  it("names no person and makes no link from a builder's text", () => {
    const { text } = eventMessage({ type: "feature-parked", feature: "one", question: "<!channel> <@U1> see https://x.invalid", tried: "t", suggestedDefault: "s" }, { features: [{ id: "one", repo: "app" }] })
    assert.doesNotMatch(text, /<!|<@|:\/\//)
  })
})

const TWO = `[[features]]
id = "one"
repo = "app"
goal = "Add the greeting"
files = ["src"]
exclude = []
acceptance = ["It greets"]
slices = ["Write it", "Polish it"]
[[features]]
id = "secret-plan"
repo = "other"
goal = "Private goal"
files = ["src"]
exclude = []
acceptance = ["A"]
slices = ["S"]`
const SECOND = '[repos.other]\npath = "/nowhere/other"\nbase = "main"\nbuilder = "claude"\nreviewers = ["codex"]\nchecks = [["true"]]'

async function linked(t, { ask = async () => ({ outcome: "reply", reply: "Hello" }), actions = {} } = {}) {
  const { runDir } = await factoryRun(t, { features: TWO, extra: SECOND, hidden: false })
  const root = path.dirname(path.dirname(runDir))
  const run = path.basename(runDir)
  await writeJsonAtomic(path.join(root, "active.json"), { run })
  const beat = (extra = {}) => fs.appendFile(path.join(runDir, "ticks.jsonl"), `${JSON.stringify({ at: new Date().toISOString(), run, status: "running", running: [], blocked: "", waits: {}, errors: [], ...extra })}\n`)
  await beat()
  const slack = createFakeSlack({ expectedToken: TOKEN, firstTs: Math.floor(Date.now() / 1000) })
  const asked = []
  const make = () => createSlackLink(root, runDir, { slack: { channel: CHANNEL, channels: { other: OTHER } }, token: TOKEN, operator: OWNER, botUserId: FAKE_BOT_USER_ID, env: {}, fetchImpl: slack.fetch, ask: (options) => { asked.push(options.input); return ask(options) }, actions })
  let cycle = make()
  const talks = {}
  let count = 0
  const type = async (text, { thread, channel = CHANNEL, ...extra } = {}) => {
    count += 1
    const ts = `${Math.floor(Date.now() / 1000) + 500 + count}.000900`
    const key = `${channel} ${thread}`
    talks[key] = [...talks[key] ?? [], { type: "message", user: OWNER, text, ts, ...(thread ? { thread_ts: thread } : {}), ...extra }]
    if (thread) slack.replies(channel, thread, [{ type: "message", ts: thread, user: "U0000BOT", bot_id: "B1", text: "parent" }, ...talks[key]])
    else slack.history(channel, talks[key])
    const before = slack.posts.length
    await cycle()
    return slack.posts.slice(before).map(({ body }) => body)
  }
  const park = (feature = "one") => appendEvent(runDir, { type: "feature-parked", feature, reason: "question", question: "Which name?", tried: "Docs", suggestedDefault: "Keep it" })
  const thread = async (repo) => (await readSlackState(runDir)).threads[repo].ts
  const one = async () => (await readLedger(runDir)).features.one
  return { runDir, slack, asked, beat, type, park, one, thread, cycle: () => cycle(), restart: () => { cycle = make() } }
}

describe("the Slack link of a run", () => {
  it("gives the run and each project one thread, in the project's channel", async (t) => {
    const { slack, cycle, park, restart, thread } = await linked(t)
    await cycle(); await cycle()
    assert.deepEqual(slack.posts.map(({ body }) => [body.channel, body.thread_ts, /^\*(Factory run|app|other)/.exec(body.text)[1]]), [[CHANNEL, undefined, "Factory run"], [CHANNEL, undefined, "app"], [OTHER, undefined, "other"]])
    await park(); await park("secret-plan"); await cycle(); restart(); await cycle()
    assert.equal(slack.posts.length, 5, "each piece of news once, also after a restart")
    const [first, second] = slack.posts.slice(3).map(({ body }) => body)
    assert.deepEqual([first.channel, first.thread_ts], [CHANNEL, await thread("app")])
    assert.deepEqual([second.channel, second.thread_ts], [OTHER, await thread("other")])
    assert.match(first.text, new RegExp(`^<@${OWNER}> [\\s\\S]*Which name\\?[\\s\\S]*continue one: your answer`))
    assert.equal(slack.callsTo("chat.update").length, 3, "the first messages changed")
  })

  it("keeps the details of a project out of other channels", async (t) => {
    const { runDir, slack, asked, cycle, park, type, thread } = await linked(t)
    await cycle()
    await appendEvent(runDir, { type: "job-planned", job: "b", kind: "build", feature: "secret-plan", slice: 1, attempt: 1, head: "a".repeat(40) })
    await appendEvent(runDir, { type: "job-ended", job: "b", outcome: "completed", head: "b".repeat(40), problems: [{ severity: "serious", title: "Private goal flaw", evidence: "Read it", files: [] }] })
    await park("secret-plan"); await cycle()
    for (const place of ["", "app"]) {
      await type("status", { thread: await thread(place) })
      await type("what waits for me?", { thread: await thread(place) })
    }
    await type(`<@${FAKE_BOT_USER_ID}> what is new?`)
    for (const text of [...asked, ...slack.calls.filter(({ body }) => body?.channel === CHANNEL).map(({ body }) => body.text ?? "")]) assert.doesNotMatch(text, /secret-plan|Private goal/)
    const [reply] = await type("status", { thread: await thread("other"), channel: OTHER })
    assert.equal(reply.channel, OTHER)
    assert.match(reply.text, /secret-plan: Which name/)
    assert.doesNotMatch(reply.text, /\bone\b/)
  })

  it("runs a command only in the thread of the feature's own project", async (t) => {
    const { type, thread, park, one, cycle } = await linked(t)
    await park(); await cycle()
    for (const text of ["reject one", "continue one: Use blue", "note one: Use blue"]) {
      const [reply] = await type(text, { thread: await thread("other"), channel: OTHER })
      assert.match(reply.text, /belongs to another project\. Use its own thread/)
      assert.doesNotMatch(reply.text, /\bone\b/)
    }
    assert.equal((await one()).state, "parked")
    await type("continue one: Use blue", { thread: await thread("app") })
    assert.notEqual((await one()).state, "parked")
  })

  it("sends a problem to its own project's channel only", async (t) => {
    const { slack, cycle, runDir } = await linked(t)
    await cycle()
    await appendEvent(runDir, { type: "job-planned", job: "b", kind: "build", feature: "secret-plan", slice: 1, attempt: 1, head: "a".repeat(40) })
    await appendEvent(runDir, { type: "job-ended", job: "b", outcome: "completed", head: "b".repeat(40), problems: [{ severity: "serious", title: "Hidden leak", evidence: "Read it", files: [] }] })
    const before = slack.posts.length
    await cycle()
    const news = slack.posts.slice(before).map(({ body }) => body)
    assert.deepEqual(news.map(({ channel }) => channel), [OTHER])
    assert.match(news[0].text, new RegExp(`^<@${OWNER}> [\\s\\S]*Hidden leak`))
    for (const { body } of slack.calls) if (body?.channel === CHANNEL) assert.doesNotMatch(body.text ?? "", /Hidden leak/)
  })

  it("goes on in one channel while another fails, and sends the news later", async (t) => {
    const { slack, cycle, park, type, thread, one } = await linked(t)
    slack.queue("chat.postMessage", null, null, { error: "not_in_channel" })
    await assert.rejects(cycle(), /not_in_channel/)
    await park(); await park("secret-plan")
    slack.queue("chat.postMessage", null, { error: "not_in_channel" })
    await assert.rejects(cycle(), /not_in_channel/)
    assert.match(slack.posts.at(-2).body.text, /Which name/)
    await cycle()
    assert.deepEqual(slack.posts.slice(-2).map(({ body }) => body.channel), [OTHER, OTHER])
    assert.match(slack.posts.at(-1).body.text, /secret-plan\* has a question/)
    await type("reject", { thread: await thread("app") })
    assert.equal((await one()).state, "rejected")
  })

  it("sends news again when Slack failed", async (t) => {
    const { slack, cycle, park } = await linked(t)
    await cycle(); await park()
    slack.queue("chat.postMessage", { status: 503 })
    await assert.rejects(cycle(), /did not take/)
    await cycle()
    assert.match(slack.posts.at(-1).body.text, /Which name/)
  })

  it("gives the owner's answer to the one feature that waits in the thread", async (t) => {
    const { cycle, park, type, thread, one } = await linked(t)
    await cycle(); await park(); await cycle()
    const place = await thread("app")
    const [reply] = await type("continue: call it Bob", { thread: place })
    assert.match(reply.text, /one continues with your answer/)
    assert.equal(reply.thread_ts, place)
    assert.equal((await one()).answer, "call it Bob")
    assert.notEqual((await one()).state, "parked")
    await cycle()
    assert.equal((await one()).answer, "call it Bob", "one message counts once")
    assert.match((await type("note: also greet Eve", { thread: place }))[0].text, /next step/)
    assert.equal((await one()).answer, "call it Bob\n\nalso greet Eve")
    assert.match((await type("accept", { thread: place }))[0].text, /No feature here fits/)
  })

  it("hears nobody but the owner's own typing", async (t) => {
    const { cycle, park, type, thread, one, asked } = await linked(t)
    await cycle(); await park(); await cycle()
    for (const extra of [{ user: "U0000OTHER" }, { app_id: "A1" }, { bot_id: "B1" }, { subtype: "message_changed" }]) assert.deepEqual(await type("reject", { thread: await thread("app"), ...extra }), [])
    assert.deepEqual(await type("pause"), [], "the channel needs a mention")
    assert.equal((await one()).state, "parked")
    assert.equal(asked.length, 0)
  })

  it("asks before it does what the model proposes, and an offer ends with the next message", async (t) => {
    const { cycle, park, type, thread: threadOf, one, asked } = await linked(t, { ask: async () => ({ outcome: "reply", reply: "It asks for a name.\nPROPOSE: continue one: Bob" }) })
    await cycle(); await park(); await cycle()
    const thread = await threadOf("app")
    const [offer] = await type("just go with Bob", { thread })
    assert.match(offer.text, /It asks for a name\.[\s\S]*Should I continue one: Bob\? Reply `yes`/)
    assert.doesNotMatch(offer.text, /PROPOSE/)
    assert.match(asked[0], /Which name\?[\s\S]*just go with Bob/)
    assert.equal((await one()).state, "parked")
    await type("status", { thread })
    assert.match((await type("yes", { thread }))[0].text, /nothing to confirm/)
    assert.equal((await one()).state, "parked")
    await type("go with Bob", { thread })
    await type("yes", { thread })
    assert.equal((await one()).answer, "Bob")
  })

  it("does not let a confirmation accept work that changed after the question", async (t) => {
    const { runDir, cycle, type, thread: threadOf, one } = await linked(t, { ask: async () => ({ outcome: "reply", reply: "PROPOSE: continue one: Bob" }) })
    const park = (question) => appendEvent(runDir, { type: "feature-parked", feature: "one", reason: "question", question, tried: "Docs", suggestedDefault: "Keep it" })
    await cycle(); await park("Which name?"); await cycle()
    const thread = await threadOf("app")
    await type("go with Bob", { thread })
    await appendEvent(runDir, { type: "owner-decision", feature: "one", decision: "continue", note: "Eve" })
    // The same words at the same commit are still a new question.
    await park("Which name?")
    assert.match((await type("yes", { thread })).at(-1).text, /one changed after I asked you/)
    assert.equal((await one()).state, "parked")
    assert.equal((await one()).answer, "Eve")
  })

  it("says so when it stopped in the middle of a command, and never runs it twice", async (t) => {
    let runs = 0
    const crash = () => { runs += 1; return new Promise(() => {}) }
    const { runDir, cycle, type, thread: threadOf, slack, restart } = await linked(t, { actions: { pause: crash } })
    await cycle()
    const thread = await threadOf("app")
    type("pause", { thread })
    while (!runs) await delay(10)
    restart(); await cycle(); await cycle()
    assert.equal(runs, 1)
    const told = slack.posts.filter(({ body }) => /I stopped while I worked on your message "pause"/.test(body.text))
    assert.deepEqual(told.map(({ body }) => body.thread_ts), [thread])
    assert.deepEqual((await readSlackState(runDir)).open, [])
  })

  it("posts a reply later when Slack failed, without running the command again", async (t) => {
    let runs = 0
    const { cycle, type, thread: threadOf, slack } = await linked(t, { actions: { pause: async () => { runs += 1 } } })
    await cycle()
    slack.queue("chat.postMessage", { status: 503 })
    await assert.rejects(type("pause", { thread: await threadOf("app") }), /did not take/)
    await cycle(); await cycle()
    assert.equal(runs, 1)
    assert.equal(slack.posts.filter(({ body }) => /^Paused the whole run/.test(body.text)).length, 2, "one refused, one delivered")
  })

  it("answers a mention in the channel, and confirms before it stops the run", async (t) => {
    const stopped = []
    const { cycle, type } = await linked(t, { actions: { stop: async (root, options) => { stopped.push(options.reason); return { saved: [] } } } })
    await cycle()
    const [reply] = await type(`<@${FAKE_BOT_USER_ID}> stop`, { channel: OTHER })
    assert.match(reply.text, /cannot be started again\? Reply `yes`/)
    assert.equal(stopped.length, 0)
    assert.match((await type("yes", { thread: reply.thread_ts, channel: OTHER }))[0].text, /Stopped/)
    assert.equal(stopped.length, 1)
  })

  it("pauses and resumes, says why a command failed, and works without the model", async (t) => {
    const { cycle, type, runDir, thread: threadOf } = await linked(t, { ask: async () => ({ outcome: "outOfUsage", reply: "" }) })
    await cycle()
    const thread = await threadOf("")
    await type("pause", { thread })
    assert.equal((await readLedger(runDir)).status, "paused")
    await type("resume", { thread })
    assert.equal((await readLedger(runDir)).status, "running")
    assert.match((await type("accept one", { thread })).at(-1).text, /did not work\. one is queued/)
    assert.match((await type("how is it going?", { thread })).at(-1).text, /out of usage[\s\S]*Commands still work/)
    assert.match((await type("status", { thread })).at(-1).text, /Waiting to start: 1/)
  })

  it("tries again when a model run is refused, but not for ever", async (t) => {
    let refusals = 2
    const { cycle, type, thread: threadOf, asked } = await linked(t, { ask: async () => (refusals-- > 0 ? { outcome: "failed", profileFailed: true } : { outcome: "reply", reply: "Fine" }) })
    await cycle()
    const thread = await threadOf("app")
    assert.equal((await type("how is it?", { thread })).at(-1).text, "Fine")
    refusals = 9
    assert.match((await type("and now?", { thread })).at(-1).text, /could not answer/)
    assert.equal(asked.length, 6)
  })

  it("works as one program, starts once, and ends with the run", async (t) => {
    const { root, runDir } = await factoryRun(t, { extra: `[slack]\nchannel = "${CHANNEL}"` })
    const factory = path.dirname(path.dirname(runDir)), home = path.join(root, "home"), log = path.join(root, "calls.jsonl")
    await fs.mkdir(home)
    await fs.writeFile(path.join(home, "slack.json"), JSON.stringify({ botToken: TOKEN, operator: OWNER }), { mode: 0o600 })
    await writeJsonAtomic(path.join(factory, "active.json"), { run: path.basename(runDir) })
    const start = () => {
      const child = spawn(process.execPath, ["--import", new URL("./helpers/fake-slack-preload.mjs", import.meta.url).href, new URL("../src/brain_train/cli.mjs", import.meta.url).pathname, "factory", "slack", "--run", path.basename(runDir)],
        { env: { ...process.env, ...fakeSlackProcessEnv({ logPath: log }), BRAIN_TRAIN_HOME: home, BTRAIN_FACTORY_ROOT: factory }, stdio: ["ignore", "ignore", "inherit"] })
      t.after(() => child.kill("SIGKILL"))
      return new Promise((resolve) => child.on("exit", resolve))
    }
    const first = start()
    const { charter } = await readConfirmedCharter(runDir, { digest: (await readLedger(runDir)).digest, startedAt: Date.now(), now: Date.now() })
    while (!(await readSlackState(runDir)).threads.app) await delay(100)
    assert.equal(await needsSlackLink(runDir, charter), false)
    assert.equal(await start(), 0, "a second program leaves at once")
    await appendEvent(runDir, { type: "run-ended", reason: "Done." })
    assert.equal(await first, 0)
    assert.equal(await needsSlackLink(runDir, charter), true)
    const posts = (await fs.readFile(log, "utf8")).split("\n").filter((line) => line.includes("chat.postMessage") && line.includes("The run ended"))
    assert.ok(posts.length >= 1)
  })

  it("is started by a pass only when the charter names a channel", async (t) => {
    for (const [extra, expected] of [["", 0], [`[slack]\nchannel = "${CHANNEL}"`, 1]]) {
      const { runDir, env } = await factoryRun(t, { extra })
      const root = path.dirname(path.dirname(runDir)), started = []
      await writeJsonAtomic(path.join(root, "active.json"), { run: path.basename(runDir) })
      await runTick(root, { env, launch: (place, args) => started.push(args), free: async () => 1e12, unschedule: async () => {} })
      assert.equal(started.filter(([command]) => command === "slack").length, expected)
    }
  })

  it("reports a silent or blocked factory, and the end", async (t) => {
    const { cycle, beat, slack, runDir } = await linked(t)
    await cycle()
    await beat({ blocked: "Less than 5 GB of storage is free." }); await cycle()
    assert.match(slack.posts.at(-1).body.text, /Nothing new starts: Less than 5 GB/)
    await beat({ at: new Date(Date.now() - 3_600_000).toISOString() }); await cycle()
    assert.ok(slack.posts.some(({ body }) => /stopped responding\. Reply `recover`/.test(body.text)))
    await appendEvent(runDir, { type: "run-ended", reason: "Done." })
    assert.equal(await cycle(), false)
    assert.ok(slack.posts.some(({ body }) => /The run ended\. Done\./.test(body.text)))
  })
})

describe("the charter's Slack channel", () => {
  const text = (slack) => `version = 1\nexpires = "${new Date(Date.now() + 86_400_000).toISOString()}"\nconfirmed_by = "O"\n${slack}\n[repos.app]\npath = "/p"\nbase = "main"\nbuilder = "claude"\nreviewers = ["codex"]\nchecks = [["true"]]\n[[features]]\nid = "one"\nrepo = "app"\ngoal = "G"\nfiles = ["src"]\nexclude = []\nacceptance = ["A"]\nslices = ["S"]\n`
  const read = (slack) => readCharter(text(slack), { startedAt: Date.now() })

  it("is off unless the owner names one channel, and is shown before the start", async () => {
    assert.equal(read("").slack, null)
    assert.match(describeCharter(read("")), /in Slack: off/)
    assert.match(describeCharter(read(`[slack]\nchannel = "${CHANNEL}"`)), new RegExp(`in Slack: channel ${CHANNEL}`))
    for (const bad of ["[slack]", '[slack]\nchannel = "#general"', `[slack]\nchannel = "${CHANNEL}"\noperator = "U1"`, `[slack]\nchannel = "${CHANNEL}"\n[slack.channels]\nnone = "${OTHER}"`, `[slack]\nchannel = "${CHANNEL}"\n[slack.channels]\napp = "#general"`]) assert.throws(() => read(bad), /slack/)
    assert.match(describeCharter(read(`[slack]\nchannel = "${CHANNEL}"\n[slack.channels]\napp = "${OTHER}"`)), new RegExp(`channel ${CHANNEL}, app in ${OTHER}`))
    assert.equal(await needsSlackLink("/none", read("")), false)
    assert.equal(await needsSlackLink("/none", read(`[slack]\nchannel = "${CHANNEL}"`)), true)
  })

  it("fails the readiness check when the app cannot read the channel, and posts nothing", async (t) => {
    const { root } = await factoryRun(t)
    const home = path.join(root, "home")
    await fs.mkdir(home)
    const env = { BRAIN_TRAIN_HOME: home }
    const slack = createFakeSlack({ expectedToken: TOKEN })
    const problem = () => slackProblem(CHANNEL, { env, fetchImpl: slack.fetch })
    assert.match(await problem(), /missing-token/)
    const file = path.join(home, "slack.json")
    await fs.writeFile(file, JSON.stringify({ botToken: TOKEN }), { mode: 0o600 })
    assert.match(await problem(), /operator/)
    await fs.writeFile(file, JSON.stringify({ botToken: TOKEN, operator: OWNER }))
    assert.equal(await problem(), "")
    slack.setDefault("conversations.history", { error: "not_in_channel" })
    assert.match(await problem(), /not_in_channel/)
    assert.equal(slack.posts.length, 0)
  })
})
