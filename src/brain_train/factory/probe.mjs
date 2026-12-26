// Spec 029 FR-032, FR-039: one small request that shows whether a provider
// works, and who pays for it.

import { execFile } from "node:child_process"
import fs from "node:fs/promises"
import path from "node:path"
import { promisify } from "node:util"
import { splitRunnerWords } from "../review/runner-table.mjs"
import { classifyRun, providerOf } from "./classify.mjs"
import { PROVIDER_FAILURES, readTail, workerEnv } from "./job.mjs"
import { runCommand } from "./process.mjs"
import { beginCheck, reportFailure, reportInconclusive, reportSuccess } from "./providers.mjs"

const exec = promisify(execFile)
const PROBE_MS = 3 * 60_000
const parse = (line) => { try { return JSON.parse(line) } catch { return null } }

function probeCommand(runner) {
  const [executable, ...words] = splitRunnerWords(runner)
  const at = words.findIndex((word) => /^(?:--model|-m)(?:=|$)/.test(word))
  const model = at < 0 ? [] : words[at].includes("=") ? [words[at]] : [words[at], words[at + 1]]
  const provider = providerOf(executable)
  if (provider === "claude") {
    return [executable, "-p", ...model, "--strict-mcp-config", "--setting-sources", "", "--tools", "", "--no-session-persistence", "--output-format", "stream-json", "--verbose"]
  }
  if (provider === "codex") return [executable, "exec", ...model, "--json", "--ephemeral", "--sandbox", "read-only", "--skip-git-repo-check", "-"]
  throw new Error(`btrain cannot check the runner "${runner}".`)
}

/** Why this runner could cost money, or "". */
async function billingProblem(provider, executable, stdout, env) {
  if (provider === "claude") {
    const events = stdout.split("\n").map(parse).filter(Boolean)
    const source = events.find((event) => event.type === "system" && event.subtype === "init")?.apiKeySource
    if (source !== "none") return `Claude would use an API key (${source ?? "unknown"}).`
    const limits = events.findLast((event) => event.type === "rate_limit_event")?.rate_limit_info
    if (!limits) return "Claude did not say whether paid extra usage is off."
    return limits.isUsingOverage !== false || limits.overageStatus !== "rejected" ? "Paid extra usage is on for this Claude account." : ""
  }
  // The answer is on standard error in some versions.
  const asked = exec(executable, ["login", "status"], { env: workerEnv(env), timeout: 20_000 })
  asked.child.stdin?.end()
  const { stdout: out, stderr } = await asked.catch((error) => error)
  return /logged in using chatgpt/i.test(`${out}${stderr}`) ? "" : "Codex is not signed in with a ChatGPT plan."
}

/** Send one small request. `dir` must be a new folder outside every project. */
export async function probeRunner(runner, { dir, env, timeoutMs = PROBE_MS, onStart }) {
  const command = probeCommand(runner)
  await fs.mkdir(dir, { recursive: true, mode: 0o700 })
  const [stdout, stderr] = [path.join(dir, "output.jsonl"), path.join(dir, "stderr.log")]
  const run = await runCommand(command, { cwd: dir, env: workerEnv(env), input: "Reply with OK.\n", stdout, stderr, timeoutMs, onStart })
  const text = await readTail(stdout)
  const outcome = classifyRun({
    executable: command[0], exitCode: run.exitCode, spawnError: run.spawnError, stdout: text, stderr: await readTail(stderr),
    stopped: run.timedOut ? "overtime" : null, completed: run.exitCode === 0,
  }, Date.now())
  const billing = outcome.failure ? "" : await billingProblem(outcome.provider, command[0], text, env)
  return { ...outcome, billing }
}

/** Run one check that the tick claimed, and report it. A second start of it does nothing. */
export async function checkProvider(root, { provider, check, runner, env }) {
  const startedAt = Date.now()
  if (!await beginCheck(root, { provider, check }, { now: startedAt })) return null
  const outcome = await probeRunner(runner, { dir: path.join(root, "checks", `${provider}-${check}`), env })
  const now = Date.now()
  // A plan at its limit can continue on paid usage. The work must wait instead.
  if (outcome.billing) await reportFailure(root, { provider, reason: "billing", evidence: outcome.billing }, { now, startedAt, check })
  else if (!outcome.failure) await reportSuccess(root, provider, { now, startedAt, check })
  else if (PROVIDER_FAILURES.includes(outcome.failure)) {
    await reportFailure(root, { provider, reason: outcome.failure, evidence: outcome.evidence, resetAt: outcome.resetAt }, { now, startedAt, check })
  } else await reportInconclusive(root, provider, { now, check })
  return outcome
}
