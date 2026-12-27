// Spec 029 FR-060: the owner changes the charter of a run that is going on.
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import fs from "node:fs/promises"
import path from "node:path"
import { compareCharters, readCharter, readConfirmedCharter } from "../src/brain_train/factory/charter.mjs"
import { appendEvent, readLedger } from "../src/brain_train/factory/ledger.mjs"
import { isAlive, processIdentity } from "../src/brain_train/factory/process.mjs"
import { amendRun, readAmendment } from "../src/brain_train/factory/run.mjs"
import { hiddenPath } from "../src/brain_train/factory/hidden.mjs"
import { runJob } from "../src/brain_train/factory/worker.mjs"
import { factoryRun } from "./helpers/factory-run.mjs"

const NEW = `
[[features]]
id = "two"
repo = "app"
goal = "Say goodbye"
files = ["docs"]
exclude = []
acceptance = ["It says goodbye"]
slices = ["Write it"]
`
/** A run with an active.json, as the owner's start leaves it. */
async function running(t, options) {
  const run = await factoryRun(t, { hidden: false, ...options })
  const factory = path.dirname(path.dirname(run.runDir))
  await fs.writeFile(path.join(factory, "active.json"), JSON.stringify({ run: path.basename(run.runDir) }))
  return { ...run, factory, text: await fs.readFile(path.join(run.runDir, "charter.toml"), "utf8") }
}

const shown = async (run) => ({ run: path.basename(run.runDir), digest: (await readLedger(run.runDir)).digest })

describe("an amendment", () => {
  it("counts only for the charter that the owner was shown", async (t) => {
    const run = await running(t)
    const seen = await shown(run)
    // Another terminal takes a command away while this one waits for the name.
    await amendRun(run.factory, { text: run.text.replace('commands = ["npm run lint"]', "commands = []"), shown: seen })
    const before = await fs.readdir(run.runDir)
    let scheduled = 0
    const late = { text: `${run.text}${NEW}`, shown: seen, schedule: async () => { scheduled += 1 } }
    await assert.rejects(amendRun(run.factory, late), /changed after its changes were shown/)
    assert.deepEqual([scheduled, await fs.readdir(run.runDir)], [0, before], "nothing was written")
    await assert.rejects(amendRun(run.factory, { ...late, shown: { ...await shown(run), run: "run-other" } }), /changed after/)
    // Two terminals at the same time: the late one leaves no trace of itself.
    const now = await shown(run)
    const schedules = []
    const hidden = `${run.text}${NEW}`.replace('id = "two"', 'id = "two"\nhidden = "two.json"')
    const folder = (name) => path.join(run.root, name)
    for (const name of ["a", "b"]) {
      await fs.mkdir(folder(name))
      await fs.writeFile(path.join(folder(name), "two.json"), JSON.stringify({ scenarios: [{ behavior: name, command: ["true"] }] }))
    }
    const amended = (name) => amendRun(run.factory, { text: hidden, folder: folder(name), shown: now, schedule: async () => { schedules.push(name); await new Promise((done) => setTimeout(done, 200)) } })
    const results = await Promise.allSettled([amended("a"), amended("b")])
    assert.deepEqual(results.map(({ status }) => status).sort(), ["fulfilled", "rejected"])
    const winner = results[0].status === "fulfilled" ? "a" : "b"
    assert.deepEqual(schedules, [winner])
    assert.equal(JSON.parse(await fs.readFile(hiddenPath(run.runDir, "two"), "utf8")).scenarios[0].behavior, winner)
  })

  it("replaces a charter file that an interrupted attempt cut off", async (t) => {
    const run = await running(t)
    const text = `${run.text}${NEW}`
    const digest = createHash("sha256").update(text).digest("hex")
    await fs.writeFile(path.join(run.runDir, `charter-${digest}.toml`), text.slice(0, 40), { mode: 0o400 })
    await fs.writeFile(path.join(run.runDir, `charter-${digest}.toml.new`), text.slice(0, 20), { mode: 0o400 })
    await amendRun(run.factory, { text, shown: await shown(run) })
    const state = await readLedger(run.runDir)
    const { charter } = await readConfirmedCharter(run.runDir, { digest: state.digest, startedAt: Date.parse(state.startedAt), now: Date.now() })
    assert.ok(charter.features.some(({ id }) => id === "two"))
    assert.deepEqual((await fs.readdir(run.runDir)).filter((name) => name.endsWith(".new")), [])
  })

  it("can be given again after an interruption, before or after the event", async (t) => {
    const run = await running(t)
    const text = `${run.text}${NEW}`
    const order = []
    const { digest } = await readLedger(run.runDir)
    await assert.rejects(amendRun(run.factory, { text, shown: await shown(run), schedule: async () => { throw new Error("launchd") } }), /launchd/)
    assert.equal((await readLedger(run.runDir)).digest, digest, "an old version never sees the new event")
    await amendRun(run.factory, { text, shown: await shown(run), schedule: async () => { order.push((await readLedger(run.runDir)).digest) } })
    assert.deepEqual(order, [digest], "the version comes first")
    await amendRun(run.factory, { text, shown: await shown(run) })
    assert.ok((await readLedger(run.runDir)).features.two)
  })

  it("adds work and commands, keeps the first charter, and leaves work as it is", async (t) => {
    const run = await running(t, { builder: 'commit("src/a.txt", "two"); finish()' })
    const job = await run.plan("build")
    const text = `${run.text.replace('commands = ["npm run lint"]', 'commands = ["npm run lint", "node --test"]').replace("[repos.app]", "[limits]\nfix_rounds = 4\n[repos.app]")}${NEW}`
    const { changes, added } = await readAmendment(run.factory, text)
    assert.deepEqual(changes, ["app builder may also run: node --test", "fix_rounds: 2 to 4"])
    assert.deepEqual(added.map(({ id }) => id), ["two"])
    const before = await readLedger(run.runDir)
    await amendRun(run.factory, { text, shown: await shown(run) })
    const state = await readLedger(run.runDir)
    assert.notEqual(state.digest, before.digest)
    assert.deepEqual([state.features.one.job, state.features.two.state, state.limits.fix_rounds], [job, "queued", 4])
    assert.equal(await fs.readFile(path.join(run.runDir, "charter.toml"), "utf8"), run.text)
    const startedAt = Date.parse(state.startedAt)
    const { charter } = await readConfirmedCharter(run.runDir, { digest: state.digest, startedAt, now: Date.now() })
    assert.ok(charter.repos.app.commands.includes("node --test"))
    assert.equal((await readConfirmedCharter(run.runDir, { digest: before.digest, startedAt, now: Date.now() })).charter.features.length, 1)
    // A job that was planned before goes on.
    const { event } = await runJob(run.runDir, job, { env: run.env })
    assert.equal(event.outcome, "completed", JSON.stringify(event))
    await assert.rejects(appendEvent(run.runDir, { type: "charter-amended", digest: "x", from: before.digest, permissions: [], limits: {}, features: [], rechecked: [] }), /in the meantime/)
  })

  it("finds a later edit of the amended text", async (t) => {
    const run = await running(t)
    const text = `${run.text}${NEW}`
    await amendRun(run.factory, { text, shown: await shown(run) })
    const { digest, startedAt } = await readLedger(run.runDir)
    const file = path.join(run.runDir, `charter-${digest}.toml`)
    await fs.chmod(file, 0o600)
    await fs.writeFile(file, `${text}\n# more`)
    await assert.rejects(readConfirmedCharter(run.runDir, { digest, startedAt: Date.parse(startedAt), now: Date.now() }), /was changed/)
  })

  it("may not change what the run works on, an ended run, or its past", async (t) => {
    const run = await running(t)
    const changed = (from, to) => readAmendment(run.factory, run.text.replace(from, to))
    await assert.rejects(changed("Add the greeting", "Something else"), /feature one cannot change/)
    await assert.rejects(changed('builder = "claude"', 'builder = "codex"'), /builder cannot change/)
    await assert.rejects(changed(/reviewers = \[[^\]]*\]/, 'reviewers = ["cursor-reviewer"]'), /reviewers cannot change/)
    await assert.rejects(changed("setup = []", 'setup = [["true"]]'), /setup cannot change/)
    await assert.rejects(changed('base = "main"', 'base = "other"'), /base cannot change/)
    await assert.rejects(changed('confirmed_by = "Owner"', 'confirmed_by = "Agent"'), /confirmed_by/)
    await assert.rejects(readAmendment(run.factory, run.text.replace('id = "one"', 'id = "other"')), /one cannot be removed/)
    await assert.rejects(changed(/expires = "[^"]+"/, `expires = "${new Date(Date.now() + 11 * 86_400_000).toISOString()}"`), /within 10 days/)
    await appendEvent(run.runDir, { type: "run-ended", reason: "test" })
    await assert.rejects(readAmendment(run.factory, `${run.text}${NEW}`), /ended/)
  })

  it("ends the Slack program, which still has the old charter", async (t) => {
    const run = await running(t)
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" })
    t.after(() => { try { process.kill(child.pid, "SIGKILL") } catch { /* it has ended */ } })
    const identity = await processIdentity(child.pid)
    await fs.writeFile(path.join(run.runDir, "slack-process.json"), JSON.stringify(identity))
    await amendRun(run.factory, { text: `${run.text}${NEW}`, shown: await shown(run) })
    assert.equal(await isAlive(identity), false)
  })

  it("names a permission that it takes away", () => {
    const text = (commands) => `version = 1
expires = "2026-01-12T12:00:00Z"
confirmed_by = "Owner"
[repos.app]
path = "/work/app"
base = "main"
builder = "claude"
reviewers = ["codex-reviewer"]
checks = [["npm", "test"]]
commands = ${JSON.stringify(commands)}
[[features]]
id = "one"
repo = "app"
goal = "Do it"
files = ["src"]
exclude = []
acceptance = ["Works"]
slices = ["Only"]`
    const read = (commands) => readCharter(text(commands), { startedAt: Date.parse("2026-01-10T12:00:00Z") })
    assert.deepEqual(compareCharters(read(["npm run a"]), read(["npm run b"])).rechecked, [])
    const other = readCharter(text([]).replace("npm\", \"test", "npm\", \"run\", \"all"), { startedAt: Date.parse("2026-01-10T12:00:00Z") })
    assert.deepEqual(compareCharters(read([]), other).rechecked, ["app"])
    assert.deepEqual(compareCharters(read(["npm run a"]), read(["npm run b"])).changes, ["app builder may also run: npm run b", "app builder may no longer run: npm run a"])
  })
})
