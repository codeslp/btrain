import { it } from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { withoutLaneScope } from "./helpers/runner-scope.mjs"

const machine = {
  schemaVersion: 2,
  actors: ["client"],
  variables: { count: [0, 1, 2] },
  initial: { count: 0 },
  actions: [
    { id: "write", actor: "client", when: { count: 0 }, set: { count: 1 } },
    { id: "retry", actor: "client", when: { count: 1 }, set: { count: 1 } },
  ],
  rules: [{ id: "Once", action: "retry", forbidden: { count: 2 }, fault: { count: 2 }, observation: "One job" }],
  assumptions: ["Atomic"],
  bounds: "One job",
  exclusions: ["Progress"],
}

it("sends an edited draft to decide and a deleted draft back to author", async (t) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "formal-edited-"))
  t.after(() => fs.rm(tmp, { recursive: true, force: true }))
  const root = path.join(tmp, "repo")
  await fs.mkdir(root)
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim()
  const cli = path.resolve("src/brain_train/cli.mjs")
  const env = {
    ...withoutLaneScope(),
    BTRAIN_AGENT: "writer",
    BRAIN_TRAIN_HOME: path.join(tmp, "home"),
    BTRAIN_NO_REVIEW_DISPATCH: "1",
  }
  const run = (args, input = "") =>
    execFileSync(process.execPath, [cli, ...args], { cwd: root, encoding: "utf8", stdio: "pipe", input, env })
  git("init", "-q")
  git("config", "user.name", "Test")
  git("config", "user.email", "test@example.org")
  await fs.writeFile(path.join(root, "rules.md"), "# Delivery\nA repeated write may never duplicate a job.")
  git("add", "rules.md")
  git("commit", "-qm", "rules")
  const base = git("rev-parse", "HEAD")
  run(["init", root, "--tracked", "--core-only", "--yes", "--no-hooks", "--agents", "writer,claude"])
  run(["formal", "init", "--mode", "advisory", "--apply"])
  run(["handoff", "claim", "--task", "adjust formatting", "--files", "service.js", "--owner", "writer", "--reviewer", "claude"])
  await fs.writeFile(path.join(root, "service.js"), "function retryDelivery() {}")
  git("add", "service.js")
  git("commit", "-qm", "implementation")
  const head = git("rev-parse", "HEAD")
  const review = ["review", "code", "--lane", "a", "--base", base, "--head", head]
  const plan = () => JSON.parse(run([...review, "--format", "json"])).formal
  const finding = plan().findings[0].id
  const author = ["formal", "author", "--lane", "a", "--base", base, "--head", head, "--contract", finding, "--source", "rules.md", "--heading", "Delivery"]
  const input = JSON.stringify(machine)
  const { draft } = JSON.parse(run(author, input))
  assert.equal(plan().findings[0].next, "inspect")

  // A deleted draft can be authored again, so the plan must not block that.
  await fs.rm(draft)
  assert.equal(plan().findings[0].next, "author")
  run(author, input)
  assert.equal(plan().findings[0].next, "inspect")

  await fs.appendFile(draft + ".tla", "changed")
  const edited = plan()
  assert.equal(edited.findings[0].next, "decide")
  assert.equal(edited.command, undefined)
  assert.match(edited.decide, new RegExp(`^btrain formal decide --lane a --contract ${finding} --head ${head} `))
  const text = run(review)
  assert.match(text, /\[decide\]/)
  assert.match(text, /draft changed after it was recorded/)
  assert.doesNotMatch(text, /Write the structured rules/)
  assert.throws(() => run(author, input), /already staged/)

  // The printed command works once its placeholders are filled in.
  const values = { action: "defer", reason: "Rule unclear", when: "Next review" }
  const args = edited.decide.split(" ").slice(1).map((word) => word.replace(/^<(\w+)[^>]*>$/, (_, name) => values[name]))
  run(args)
  assert.equal(plan().findings[0].next, "recorded")
})
