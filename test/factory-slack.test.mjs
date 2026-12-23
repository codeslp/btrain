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

const CHANNEL = "C0000FAKE", OWNER = "U0000OWNER", TOKEN = "fake-token"
const features = ["one", "two-b"]

describe("Slack commands", () => {
  it("runs only a whole, exact command", () => {
    const parse = (text, thread = "one") => parseCommand(text, { features, thread })
    assert.deepEqual(parse("Accept"), { action: "accept", feature: "one", note: "" })
    assert.deepEqual(parse("reject two-b"), { action: "reject", feature: "two-b", note: "" })
    assert.deepEqual(parse("continue: use\nthe old name"), { action: "continue", feature: "one", note: "use\nthe old name" })
    assert.deepEqual(parse("note two-b: keep it small"), { action: "note", feature: "two-b", note: "keep it small" })
    assert.deepEqual(parse("`pause`"), { action: "pause" })
    assert.deepEqual(parse("accept", ""), { action: "accept", missing: true })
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

async function linked(t, { ask = async () => ({ outcome: "reply", reply: "Hello" }), actions = {} } = {}) {
  const { runDir, plan } = await factoryRun(t)
  const root = path.dirname(path.dirname(runDir))
  const run = path.basename(runDir)
  await writeJsonAtomic(path.join(root, "active.json"), { run })
  const beat = (extra = {}) => fs.appendFile(path.join(runDir, "ticks.jsonl"), `${JSON.stringify({ at: new Date().toISOString(), run, status: "running", running: [], blocked: "", waits: {}, errors: [], ...extra })}\n`)
  await beat()
  const slack = createFakeSlack({ expectedToken: TOKEN, firstTs: Math.floor(Date.now() / 1000) })
  const asked = []
  const make = () => createSlackLink(root, runDir, { channel: CHANNEL, token: TOKEN, operator: OWNER, botUserId: FAKE_BOT_USER_ID, env: {}, fetchImpl: slack.fetch, ask: (options) => { asked.push(options.input); return ask(options) }, actions })
  let cycle = make()
  const talks = {}
  let count = 0
  const type = async (text, { thread, ...extra } = {}) => {
    count += 1
    const ts = `${Math.floor(Date.now() / 1000) + 500 + count}.000900`
    const message = { type: "message", user: OWNER, text, ts, ...(thread ? { thread_ts: thread } : {}), ...extra }
    const key = thread ?? "top"
    talks[key] = [...talks[key] ?? [], message]
    if (thread) slack.replies(CHANNEL, thread, [{ type: "message", ts: thread, user: "U0000BOT", bot_id: "B1", text: "parent" }, ...talks[key]])
    else slack.history(CHANNEL, talks[key])
    const before = slack.posts.length
    await cycle()
    return slack.posts.slice(before).map(({ body }) => body)
  }
  const park = () => appendEvent(runDir, { type: "feature-parked", feature: "one", reason: "question", question: "Which name?", tried: "Docs", suggestedDefault: "Keep it" })
  const one = async () => (await readLedger(runDir)).features.one
  return { root, runDir, slack, asked, beat, type, park, one, plan, cycle: () => cycle(), restart: () => { cycle = make() }, state: () => readSlackState(runDir) }
}

describe("the Slack link of a run", () => {
  it("posts one page, then each piece of news once, also after a restart", async (t) => {
    const { slack, cycle, park, restart, state } = await linked(t)
    await cycle(); await cycle()
    assert.equal(slack.posts.length, 1)
    assert.match(slack.posts[0].body.text, /Factory run r1/)
    await park(); await cycle(); restart(); await cycle()
    assert.equal(slack.posts.length, 2)
    const { text, thread_ts: thread } = slack.posts[1].body
    assert.equal(thread, undefined)
    assert.match(text, new RegExp(`^<@${OWNER}> [\\s\\S]*Which name\\?[\\s\\S]*continue: your answer`))
    assert.ok((await state()).threads.one)
    assert.ok(slack.callsTo("chat.update").length >= 1, "the page changed")
  })

  it("sends news again when Slack failed, and the ledger is not touched", async (t) => {
    const { slack, cycle, park } = await linked(t)
    await cycle(); await park()
    slack.queue("chat.postMessage", { status: 503 })
    await assert.rejects(cycle(), /did not take/)
    await cycle()
    assert.match(slack.posts.at(-1).body.text, /Which name/)
  })

  it("gives the owner's answer to the feature of the thread", async (t) => {
    const { cycle, park, type, state, one } = await linked(t)
    await cycle(); await park(); await cycle()
    const thread = (await state()).threads.one
    const [reply] = await type("continue: call it Bob", { thread })
    assert.match(reply.text, /continues with your answer/)
    assert.equal(reply.thread_ts, thread)
    assert.equal((await one()).answer, "call it Bob")
    assert.notEqual((await one()).state, "parked")
    await cycle()
    assert.equal((await one()).answer, "call it Bob", "one message counts once")
    const [note] = await type("note: also greet Eve", { thread })
    assert.match(note.text, /next step/)
    assert.equal((await one()).answer, "call it Bob\n\nalso greet Eve")
  })

  it("hears nobody but the owner's own typing", async (t) => {
    const { cycle, park, type, state, one, asked } = await linked(t)
    await cycle(); await park(); await cycle()
    const thread = (await state()).threads.one
    for (const extra of [{ user: "U0000OTHER" }, { app_id: "A1" }, { bot_id: "B1" }, { subtype: "message_changed" }]) assert.deepEqual(await type("reject", { thread, ...extra }), [])
    assert.deepEqual(await type("pause"), [], "the channel needs a mention")
    assert.equal((await one()).state, "parked")
    assert.equal(asked.length, 0)
  })

  it("asks before it does what the model proposes, and an offer ends with the next message", async (t) => {
    const { cycle, park, type, state, one, asked } = await linked(t, { ask: async () => ({ outcome: "reply", reply: "It asks for a name.\nPROPOSE: continue one: Bob" }) })
    await cycle(); await park(); await cycle()
    const thread = (await state()).threads.one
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

  it("answers a mention in the channel, and confirms before it stops the run", async (t) => {
    const stopped = []
    const { cycle, type } = await linked(t, { actions: { stop: async (root, options) => { stopped.push(options.reason); return { saved: [] } } } })
    await cycle()
    const [reply] = await type(`<@${FAKE_BOT_USER_ID}> stop`)
    assert.match(reply.text, /cannot be started again\? Reply `yes`/)
    assert.equal(stopped.length, 0)
    assert.match((await type("yes", { thread: reply.thread_ts }))[0].text, /Stopped/)
    assert.equal(stopped.length, 1)
  })

  it("pauses and resumes, says why a command failed, and works without the model", async (t) => {
    const { cycle, type, runDir, state } = await linked(t, { ask: async () => ({ outcome: "outOfUsage", reply: "" }) })
    await cycle()
    const { run: thread } = await state()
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
    const { cycle, type, state, asked } = await linked(t, { ask: async () => (refusals-- > 0 ? { outcome: "failed", profileFailed: true } : { outcome: "reply", reply: "Fine" }) })
    await cycle()
    const { run: thread } = await state()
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
    while (!(await readSlackState(runDir)).run) await delay(100)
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
    for (const bad of ["[slack]", '[slack]\nchannel = "#general"', `[slack]\nchannel = "${CHANNEL}"\noperator = "U1"`]) assert.throws(() => read(bad), /slack/)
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
