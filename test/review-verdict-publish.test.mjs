// A verdict is published in two steps under the handoff lock: the lane's new
// status, then its event. The coordinator watches the lane from another
// process. It must not stop the reviewer between or just after those steps, or
// the lane reads resolved with no `resolve` event and an orphaned lock.
import "./helpers/session-env.mjs"
import { describe, it, after } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { execFile } from "node:child_process"
import { fileURLToPath, pathToFileURL } from "node:url"
import { promisify } from "node:util"
import { runReviewRequest } from "../src/brain_train/review/request.mjs"
import { createFakeClock } from "./helpers/fake-clock.mjs"
import { fakeRunnerEnv, installFakeRunner, readFakeRunnerLog, writeFakeRunnerScenario } from "./helpers/fake-runner.mjs"
import { withoutLaneScope } from "./helpers/runner-scope.mjs"

const exec = promisify(execFile)
const CLI = fileURLToPath(new URL("../src/brain_train/cli.mjs", import.meta.url))
const OWNER = "claude"
const REVIEWER = "codex-reviewer"

const roots = []
after(() => Promise.all(roots.map((root) => fs.rm(root, { recursive: true, force: true }))))

// Loaded into every btrain process. It widens the gap between the two writes
// of a verdict, which is a few milliseconds on an idle machine, so the
// coordinator is certain to poll inside it.
const SLOW_VERDICT_EVENT = `
import fs from "node:fs/promises"
const appendFile = fs.appendFile
fs.appendFile = async (file, content, ...rest) => {
  if (/"type":"(resolve|request-changes)"/.test(String(content))) await new Promise((resolve) => setTimeout(resolve, 600))
  return appendFile(file, content, ...rest)
}
`

async function dispatchReview(step) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "btrain-verdict-publish-")))
  roots.push(root)
  const repo = path.join(root, "repo")
  const scenarioPath = path.join(root, "scenario.json")
  const logPath = path.join(root, "runner-log.jsonl")
  const preload = path.join(root, "slow-verdict-event.mjs")
  await fs.writeFile(preload, SLOW_VERDICT_EVENT)
  await writeFakeRunnerScenario(scenarioPath, { agents: { [REVIEWER]: [step] } })
  const git = (...args) => exec("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.com", ...args])
  await exec("git", ["init", "-q", "-b", "main", repo])

  const btrain = async (args, env = {}) => {
    const options = {
      cwd: repo,
      timeout: 60_000,
      env: {
        ...withoutLaneScope(),
        BRAIN_TRAIN_HOME: path.join(root, "home"),
        BTRAIN_DASHBOARD_DISABLED: "1",
        BTRAIN_AGENT: OWNER,
        ...fakeRunnerEnv({ scenarioPath, logPath, cliPath: CLI }),
        ...env,
      },
    }
    return exec(process.execPath, [CLI, ...args], options)
  }
  await btrain(["init", repo, "--tracked", "--core-only", "--agent", OWNER, "--agent", REVIEWER])
  const shim = await installFakeRunner(path.join(root, "bin"), "codex")
  const tomlPath = path.join(repo, ".btrain", "project.toml")
  const toml = await fs.readFile(tomlPath, "utf8")
  await fs.writeFile(tomlPath, toml.replace(/\[agents\.runners\][\s\S]*?\n\[reviews\]/,
    `[agents.runners]\n"${OWNER}" = "notify"\n"${REVIEWER}" = "${shim}"\n\n[reviews]`))
  await fs.mkdir(path.join(repo, "src"))
  await fs.writeFile(path.join(repo, "src", "feature.mjs"), "export const feature = 1\n")
  await git("add", "-A")
  await git("commit", "-qm", "initial")
  await git("checkout", "-qb", "feat/x")
  await btrain(["handoff", "claim", "--lane", "a", "--task", "Change the feature", "--owner", OWNER, "--files", "src/feature.mjs"])
  await fs.writeFile(path.join(repo, "src", "feature.mjs"), "export const feature = 2\n")
  await git("commit", "-qam", "owner change")

  const { stdout } = await btrain([
    "handoff", "update", "--lane", "a", "--status", "needs-review", "--actor", OWNER, "--base", "main", "--preflight",
    "--changed", "src/feature.mjs - change the feature", "--verification", "node --test", "--gap", "None",
    "--why", "Ready for review.", "--review-ask", "Check the change.", "--timeout", "30", "--poll-interval", "0.05",
  ], { BTRAIN_NO_REVIEW_DISPATCH: "0", NODE_OPTIONS: `--import=${pathToFileURL(preload).href}` })

  const collab = path.join(repo, ".claude", "collab")
  const events = (await fs.readFile(path.join(repo, ".btrain", "events", "lane-a.jsonl"), "utf8"))
    .split("\n").filter(Boolean).map((line) => JSON.parse(line))
  const steps = (await readFakeRunnerLog(logPath)).filter((entry) => entry.kind === "step")
  return {
    stdout,
    handoff: await fs.readFile(path.join(collab, "HANDOFF_A.md"), "utf8"),
    eventTypes: events.map((event) => event.type),
    codes: steps.map((entry) => entry.code),
    locks: (await fs.readdir(collab)).filter((name) => name.includes(".lock")),
    evidence: JSON.stringify({ events: events.map((event) => [event.type, event.actor, event.recordedAt]), steps, stdout }, null, 1),
  }
}

describe("a dispatched reviewer publishing its verdict", { timeout: 90_000 }, () => {
  for (const [verdict, status] of [["resolve", "resolved"], ["request-changes", "changes-requested"]]) {
    it(`is left to record its ${verdict} event after the lane's status changes`, async () => {
      const result = await dispatchReview({ do: verdict, summary: "Checked the change" })
      assert.match(result.handoff, new RegExp(`^Status: ${status}$`, "m"), result.evidence)
      assert.equal(result.eventTypes.filter((type) => type === verdict).length, 1, result.evidence)
      assert.deepEqual(result.codes, [0], result.evidence)
      assert.deepEqual(result.locks, [], result.evidence)
      assert.doesNotMatch(result.stdout, /abort codex-reviewer/)
    })
  }

  it("is not stopped when the verdict lands between the coordinator's lane and event reads", async () => {
    const clock = createFakeClock()
    const lane = { status: "needs-review", owner: OWNER, reviewer: REVIEWER, prNumber: "", head: "h1", branch: "refs/heads/feat/x" }
    const events = [
      { type: "claim", actor: OWNER, recordedAt: clock.iso(), after: { owner: OWNER, reviewer: REVIEWER, status: "in-progress" } },
      { type: "review-request", actor: OWNER, recordedAt: clock.iso(), details: { requestId: "r1", branch: lane.branch, head: "h1", requestedAt: clock.iso() } },
    ]
    let signal
    const result = await runReviewRequest({
      candidates: { otherLab: [REVIEWER], sameLab: [] },
      now: clock.now,
      sleep: clock.sleep,
      readLane: async () => ({ ...lane }),
      readEvents: async () => {
        if (signal && lane.status === "needs-review") {
          lane.status = "ready-for-pr"
          events.push({ type: "resolve", actor: REVIEWER, recordedAt: clock.iso(), before: { status: "needs-review" }, after: { status: "ready-for-pr" } })
        }
        return structuredClone(events)
      },
      writeEvent: async (event) => { events.push({ recordedAt: clock.iso(), ...event }) },
      startAttempt: async (details) => {
        events.push({ type: "review-attempt", actor: OWNER, recordedAt: clock.iso(), details })
        return { ok: true }
      },
      runAttempt: async (args) => {
        signal = args.signal
        const exit = new Promise((resolve) => signal.addEventListener("abort", () => resolve({ exitCode: null })))
        return { exit, tail: () => "", lastOutputAt: () => null }
      },
    })
    assert.deepEqual(result, { outcome: "verdict", status: "ready-for-pr" })
    assert.equal(signal.aborted, false, "the reviewer finishes its own verdict command")
  })
})
