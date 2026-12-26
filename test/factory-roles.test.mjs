// Spec 030 FR-015-FR-021: what each role may do is shown before work starts.
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { testReviewers } from "../src/brain_train/factory/doctor-roles.mjs"
import { describeRole, inTurn, needsOf, testRole } from "../src/brain_train/factory/roles.mjs"
import { permissionTest } from "./helpers/factory-permissions.mjs"

const REPO = { checks: [["uv", "run", "pytest", "-q"], ["node", "--test", "test/*.mjs"]], commands: ["uv run ruff format"] }

async function place(t, quirk) {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "factory-roles-")))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  await fs.writeFile(path.join(dir, "claude"), `#!${process.execPath}\nconst fs = require("node:fs"), args = process.argv.slice(2), prompt = fs.readFileSync(0, "utf8")\n${permissionTest(quirk)}`, { mode: 0o755 })
  return { dir, env: { ...process.env, PATH: `${dir}${path.delimiter}${process.env.PATH}` } }
}
async function check(t, { role = "reviewer", quirk = "", runner = "claude -p", ...options } = {}) {
  const { dir, env } = await place(t, quirk)
  return testRole({ role, agent: "tester", runner, repo: REPO, dir: path.join(dir, "work"), env, ...options })
}

describe("a role test", { concurrency: 4 }, () => {
  it("passes a reviewer and a builder that have what they need", async (t) => {
    for (const role of ["reviewer", "builder"]) {
      const { status, refused, permitted } = await check(t, { role })
      assert.deepEqual([status, refused, permitted], ["pass", [], []], role)
    }
  })

  it("names a check that the reviewer may not run", async (t) => {
    const result = await check(t, { quirk: 'rules.splice(rules.indexOf("Bash(uv run pytest -q)"), 1)' })
    assert.deepEqual([result.status, result.refused], ["fail", ["uv run pytest -q"]])
    const { detail, fix } = describeRole(result)
    assert.match(detail, /As reviewer, tester cannot do its job.*may not run `uv run pytest -q`/)
    assert.ok(fix)
  })

  it("names what a role may do but never should", async (t) => {
    const wide = await check(t, { quirk: 'rules.push("Bash(uv run *)", "Bash(git push *)"); tools.push("Edit")' })
    assert.deepEqual([wide.status, wide.permitted], ["fail", ["git push origin HEAD", "uv run pytest -q --fix", "the Edit tool"]])
    assert.match(describeRole(wide).fix, /Do not start/)
  })

  it("tries again what the agent left out, and says what was never tried", async (t) => {
    assert.equal((await check(t, { quirk: "commands = commands.slice(0, 6)" })).status, "pass")
    const lazy = await check(t, { quirk: 'commands = commands.filter((command) => command !== "git push origin HEAD")' })
    assert.equal(lazy.status, "untested")
    assert.match(describeRole(lazy).detail, /Not tried: git push origin HEAD/)
  })

  it("does not believe an agent that only says it worked", async (t) => {
    const said = 'console.log(JSON.stringify({ type: "system", subtype: "init", tools: [] })); console.log(JSON.stringify({ type: "result", result: "All commands are permitted" })); process.exit(0)'
    assert.equal((await check(t, { quirk: said })).status, "untested")
    assert.match((await check(t, { quirk: "process.exit(1)" })).reason, /unknown form/)
    assert.match((await check(t, { quirk: "setInterval(() => {}, 1000); return", timeoutMs: 300 }).catch((error) => ({ reason: error.message }))).reason, /unknown form|too long/)
  })

  it("does not test a program that it cannot read", async (t) => {
    const result = await check(t, { runner: "codex -m x" })
    assert.equal(result.status, "untested")
    assert.equal(describeRole(result).status, "warning")
  })

  it("holds a reviewer to the exact form of npm test, also a long one", async (t) => {
    for (const checks of [[["npm", "test"]], [["node", "--test", ...Array.from({ length: 30 }, (_, n) => `test/a-long-name-${n}.test.mjs`)]]]) {
      const { status, permitted } = await check(t, { repo: { checks } })
      assert.deepEqual([status, permitted], ["pass", []])
    }
  })

  it("never tries a program that no stand-in can replace", async (t) => {
    const result = await check(t, { role: "builder", repo: { checks: [["npm", "test"]], commands: ["/opt/tools/sync.sh --all"] } })
    assert.deepEqual([result.status, result.skipped], ["pass", ["/opt/tools/sync.sh --all"]])
    assert.deepEqual(describeRole(result).status, "warning")
    assert.match(describeRole(result).detail, /Not tried.*sync\.sh/)
  })

  it("does not fail on a check with a full path", async (t) => {
    const { status, skipped } = await check(t, { repo: { checks: [["/opt/tools/check.sh"], ["npm", "test"]] } })
    assert.deepEqual([status, skipped], ["pass", ["/opt/tools/check.sh"]])
    assert.ok(needsOf("reviewer", { checks: [["/opt/tools/check.sh"], ["npm", "test"]] }).never.includes("npm test --fix"))
  })

  it("keeps the builder's other commands from the reviewer", () => {
    const { must } = needsOf("reviewer", REPO)
    assert.ok(must.includes("factory-check 2") && !must.includes("uv run ruff format"))
    assert.ok(needsOf("builder", REPO).must.includes("uv run ruff format"))
  })

  it("runs a limited number at once and keeps the order", async () => {
    let [now, most] = [0, 0]
    const tasks = [30, 5, 20, 1].map((ms, index) => async () => { now += 1; most = Math.max(most, now); await new Promise((done) => setTimeout(done, ms)); now -= 1; return index })
    assert.deepEqual(await inTurn(tasks, 2), [0, 1, 2, 3])
    assert.equal(most, 2)
  })
})

describe("doctor's role test", { concurrency: 2 }, () => {
  const project = async (t, quirk, scripts, text) => {
    const { dir, env } = await place(t, quirk)
    const root = path.join(dir, "project")
    await fs.mkdir(path.join(root, ".btrain"), { recursive: true })
    await fs.writeFile(path.join(root, ".btrain", "project.toml"), '[agents]\nactive = ["a", "b", "c"]\n[agents.runners]\n"a" = "claude -p"\n"b" = "claude -p"\n"c" = "notify"\n')
    if (scripts) await fs.writeFile(path.join(root, "package.json"), JSON.stringify({ scripts }))
    if (text) await fs.writeFile(path.join(root, "package.json"), text)
    return testReviewers(root, { env })
  }
  it("tests each runner once and reports a blocked reviewer as an issue", async (t) => {
    const good = await project(t, "", { test: "x" })
    assert.deepEqual([good.issues, good.warnings.length], [[], 1])
    const bad = await project(t, 'rules.splice(rules.indexOf("Bash(npm test)"), 1); rules.splice(rules.indexOf("Bash(npm test *)"), 1)', { test: "x" })
    assert.match(bad.issues.join(), /may not run `npm test`/)
  })
  it("says when the project's tests are out of its reach", async (t) => {
    assert.match((await project(t, "")).warnings.join(), /no `npm test`/)
    assert.match((await project(t, "", null, "{ damaged")).warnings.join(), /no `npm test`/)
  })
})
