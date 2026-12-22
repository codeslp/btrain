// A managed repository with one claimed lane and a saved private investigation.
import { spawnSync } from "node:child_process"
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { fixture } from "./repo.mjs"

export const btrainCli = resolve("src/brain_train/cli.mjs")
const scoutCli = resolve("src/context_scout/cli.mjs")
// Every reviewer field, as a person fills it in.
export const reviewFields = ["--preflight", "Manual preflight", "--changed", "src/delivery.js", "--verification", "tests pass",
  "--verification", "code-simplifier passed", "--gap", "Manual gap", "--why", "Manual why", "--review-ask", "Manual ask"]
const task = "Where is delivery retried?"

export function managed(t, { features = "context_scout", files = {}, storage = "--local", off = "" } = {}) {
  const f = fixture(t, {
    "src/delivery.js": "export function retryDelivery() { return 1 }\n",
    "test/delivery.test.js": "import { retryDelivery } from '../src/delivery.js'\ntest('retry delivery', () => retryDelivery())\n",
    "docs/delivery.md": "# Delivery\n\nThe retry delivery rule is documented here.\n",
    ...files,
  })
  const env = { ...f.env, BRAIN_TRAIN_HOME: join(f.base, "home"), CONTEXT_SCOUT_HOME: join(f.base, "private"),
    BTRAIN_NO_REVIEW_DISPATCH: "1", BTRAIN_DASHBOARD_DISABLED: "true", CI: "true" }
  function run(cli, args, extra, cwd = f.repo) {
    const out = spawnSync(process.execPath, [cli, ...args], { cwd, env: { ...env, ...extra }, encoding: "utf8", timeout: 60000 })
    return { code: out.status, stdout: out.stdout, stderr: out.stderr, text: out.stdout + out.stderr }
  }
  const btrain = (args, extra = {}, cwd) => run(btrainCli, args, { BTRAIN_AGENT: "claude", ...extra }, cwd)
  function ok(args, extra, cwd) {
    const out = btrain(args, extra, cwd)
    if (out.code !== 0) throw new Error(args.join(" ") + "\n" + out.text)
    return out.stdout
  }
  ok(["init", ".", storage, "--core-only", "--no-hooks", "--yes", "--agents", "claude,codex,gemini", "--lanes-per-agent", "1",
    ...(features ? ["--feature", features] : []), ...(off ? ["--no-feature", off] : [])])
  f.git("add", "-A")
  f.git("commit", "-qm", "managed")
  const claim = (extra = [], lane = "a") => ok(["handoff", "claim", "--lane", lane, "--task", "Retry work " + lane, "--owner", "claude",
    "--reviewer", "codex", "--files", lane === "a" ? "src/" : "docs/", "--base", "HEAD", ...extra])
  function save(cwd) {
    const out = run(scoutCli, ["scout", "--task", task, "--save", "--json"], {}, cwd)
    if (out.code !== 0) throw new Error(out.text)
    return JSON.parse(out.stdout)
  }
  const scout = (...args) => run(scoutCli, args)
  const log = (lane = "a") => {
    const path = join(f.repo, ".btrain/events/lane-" + lane + ".jsonl")
    return existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").map(line => JSON.parse(line)) : []
  }
  const handoff = (lane = "A") => readFileSync(join(f.repo, ".btrain/collab/HANDOFF_" + lane + ".md"), "utf8")
  const local = (extra = {}, cwd) => {
    const out = btrain(["review", "context", "--lane", "a", "--local", "--format", "json"], extra, cwd)
    return { ...out, json: out.stdout.startsWith("{") ? JSON.parse(out.stdout) : null }
  }
  const config = edit => {
    const path = join(f.repo, ".btrain/project.toml")
    writeFileSync(path, edit(readFileSync(path, "utf8")))
  }
  const slackEntries = () => {
    const dir = join(f.repo, ".btrain/slack")
    return existsSync(dir) ? readdirSync(dir, { recursive: true }).map(String).filter(name => name.endsWith(".json")) : []
  }
  return { ...f, env, task, btrain, ok, claim, save, scout, log, handoff, local, config, slackEntries }
}
