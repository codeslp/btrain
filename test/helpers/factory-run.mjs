// A disposable project, confirmed charter and run ledger for spec 029 tests.
import { execFileSync } from "node:child_process"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { confirmCharter } from "../../src/brain_train/factory/charter.mjs"
import { prepareClone } from "../../src/brain_train/factory/clone.mjs"
import { appendEvent, readLedger, runStarted } from "../../src/brain_train/factory/ledger.mjs"

export const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim()

const charterText = ({ project, setup, checks, features, reviewers, sameLab, hidden, extra }) => `
version = 1
expires = "${new Date(Date.now() + 5 * 86_400_000).toISOString()}"
confirmed_by = "Owner"
[allow]
same_lab_review = ${sameLab}
${extra}
[repos.app]
path = ${JSON.stringify(project)}
base = "main"
builder = "claude"
reviewers = ${JSON.stringify(reviewers)}
setup = ${JSON.stringify(setup)}
checks = ${JSON.stringify(checks)}
commands = ["npm run lint"]
${features ?? `[[features]]
id = "one"
repo = "app"
goal = "Add the greeting"
files = ["src"]
exclude = ["src/private"]
acceptance = ["It greets"]
slices = ["Write it", "Polish it"]
${hidden ? 'hidden = "secret-scenario.json"' : ""}`}
`

/**
 * `builder` is the body of a script that stands in for `claude`. `review` is
 * the body for a dispatched reviewer, for `claude` and `codex` alike.
 */
export async function factoryRun(t, { builder = "", setup = [], checks = [["node", "check.mjs"]], features, files = {}, review = "", reviewers = ["claude-reviewer"], sameLab = true, codex = true, hidden = true, extra = "" } = {}) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "factory-run-")))
  // A last tick can still be writing.
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }))
  const project = path.join(root, "project")
  const bin = path.join(root, "bin")
  await fs.mkdir(path.join(project, "src"), { recursive: true })
  await fs.mkdir(bin)
  await fs.writeFile(path.join(bin, "claude"), `#!${process.execPath}\n${FAKE_CLAUDE}\nif (reviewing) {\n${review}\n} else {\n${builder}\n}\n`, { mode: 0o755 })
  if (codex) await fs.writeFile(path.join(bin, "codex"), `#!${process.execPath}\n${FAKE_CLAUDE}\n${review}\n`, { mode: 0o755 })
  await fs.writeFile(path.join(project, "src", "a.txt"), "one\n")
  await fs.writeFile(path.join(project, "CLAUDE.md"), "Project rules\n")
  await fs.writeFile(path.join(project, ".gitignore"), "ignored/\n")
  await fs.writeFile(path.join(project, "check.mjs"), `import fs from "node:fs"
process.exit(fs.readFileSync("src/a.txt", "utf8").includes("bad") ? 1 : 0)\n`)
  for (const [name, body] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(project, name)), { recursive: true })
    await fs.writeFile(path.join(project, name), body)
  }
  git(project, "init", "-q", "-b", "main")
  git(project, "config", "user.name", "Project Author")
  git(project, "config", "user.email", "author@example.invalid")
  git(project, "add", "-A")
  git(project, "commit", "-qm", "first")

  const runDir = path.join(root, "factory", "runs", "r1")
  const startedAt = Date.now()
  const { charter, digest } = await confirmCharter(runDir, charterText({ project, setup, checks, features, reviewers, sameLab, hidden, extra }), { startedAt })
  await appendEvent(runDir, runStarted(charter, { digest, startedAt }))
  await prepareClone(runDir, "app", charter.repos.app)
  const base = git(project, "rev-parse", "HEAD")
  const env = { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}` }
  const plan = async (kind, extra = {}) => {
    const { one } = (await readLedger(runDir)).features
    const job = `one-s${one.slice}-${kind}-${extra.attempt ?? 1}-${(one.head ?? base).slice(0, 12)}`
    await appendEvent(runDir, { type: "job-planned", job, kind, feature: "one", slice: one.slice, attempt: 1, head: one.head ?? base, ...extra })
    return job
  }
  return { root, project, runDir, charter, base, env, plan, bin }
}

const FAKE_CLAUDE = `
const fs = require("node:fs"), cp = require("node:child_process")
const args = process.argv.slice(2)
if (args[0] === "--version") { console.log("1.0.0"); process.exit(0) }
const reviewing = process.env.BTRAIN_PEER_REVIEW === "1"
const me = process.env.BTRAIN_AGENT
const prompt = fs.readFileSync(0, "utf8")
const git = (...a) => cp.execFileSync("git", a, { encoding: "utf8" }).trim()
const commit = (file, text, message = "work") => {
  fs.mkdirSync(require("node:path").dirname(file), { recursive: true })
  fs.writeFileSync(file, text); git("add", "-A"); git("commit", "-qm", message)
}
const btrain = (...a) => cp.execFileSync("btrain", a, { encoding: "utf8" })
const verdict = (kind, summary, ...rest) => {
  btrain("handoff")
  btrain("handoff", kind, "--lane", process.env.BTRAIN_LANE, "--summary", summary, "--reviewed-head", git("rev-parse", "HEAD"), "--actor", me, ...rest)
}
const approve = () => verdict("resolve", "Read the change and its tests")
const askChanges = (text = "The greeting is wrong") => verdict("request-changes", text, "--reason-code", "spec-mismatch")
const finish = (output = {}, extra = {}) => {
  console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, terminal_reason: "completed", permission_denials: [],
    result: "ok", structured_output: { summary: "Did it", gaps: "", review_questions: "", blocking_question: "", ...output }, ...extra }))
}`
