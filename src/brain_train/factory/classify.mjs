// Spec 029 FR-022, FR-023: why a factory job ended.
//
// The evidence is the final `result` event, retry events, the exit code and the
// provider's own error output. The CLI writes those. Assistant messages and
// tool output are never read, because a worker can put any words in them.

import path from "node:path"
import { limitReset } from "../review/provider-routing.mjs"
import { classifyExit, classifyProviderQuota } from "../review/runner-table.mjs"

/** One line in which the Claude CLI reports the usage limits. A worker's words are in other events. */
export const limitEvent = (line) => {
  const event = line.includes('"rate_limit_event"') ? parseEvent(line) : null
  return event?.type === "rate_limit_event" ? event : null
}

const PROVIDERS = { claude: "claude", codex: "codex", gemini: "gemini", agent: "cursor", "cursor-agent": "cursor" }

/** The service whose availability a runner depends on, or "". */
export function providerOf(executable) {
  const name = path.basename(String(executable ?? "")).toLowerCase()
  return Object.hasOwn(PROVIDERS, name) ? PROVIDERS[name] : ""
}

function parseEvent(line) {
  try {
    const event = JSON.parse(line)
    return event !== null && typeof event === "object" ? event : null
  } catch {
    return null
  }
}

// The CLI writes these when a command in the background ends, also after the result.
const NOTICES = new Set(["task_started", "task_progress", "task_updated", "task_notification", "background_tasks_changed"])

/** The event that ended the Claude CLI's output, or null. Notices about background commands end nothing. */
export function finalEvent(stdout) {
  const lines = stdout.trimEnd().split("\n")
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const event = parseEvent(lines[index])
    if (event?.type !== "system" || !NOTICES.has(event.subtype)) return event
  }
  return null
}

function fromStatus(status) {
  if (status === 404) return "model"
  if (status === 429) return "quota"
  if (status === 401 || status === 403) return "auth"
  if (status === null || status >= 500) return "connection"
  return ""
}

// The CLI writes `result` itself when the API call failed. In every other case
// that field holds the worker's words.
function apiFailure(last, exitCode, now) {
  if (last?.type !== "result" || last.is_error !== true || last.terminal_reason !== "api_error") return null
  const message = String(last.result ?? "").trim()
  const { kind } = classifyExit({ executable: "claude", exitCode, tail: message })
  if (kind === "quota") return { failure: "quota", resetAt: limitReset(message, now), evidence: message }
  if (kind === "authentication") return { failure: "auth", evidence: message }
  const status = last.api_error_status ?? null
  // Without a status, only the CLI's own connection wording is evidence.
  if (status === null && !message.startsWith("API Error: ")) return null
  const failure = fromStatus(status)
  return failure ? { failure, evidence: message } : null
}

/** The reset that Codex names, in this computer's time zone, or null. */
function codexReset(message, now) {
  const match = /try again at (?:([A-Z][a-z]{2} \d{1,2})(?:st|nd|rd|th), (\d{4}) )?(\d{1,2}:\d\d [AP]M)/.exec(message)
  if (!match) return null
  const [, day, year, clock] = match
  const time = Date.parse(day ? `${day}, ${year} ${clock}` : `${new Date(now).toDateString()} ${clock}`)
  if (Number.isNaN(time)) return null
  return day || time > now ? time : time + 86_400_000
}

/** Why Codex says its turn failed. The CLI writes this event, not the worker. */
function codexFailure(stdout) {
  const last = parseEvent(stdout.trimEnd().split("\n").at(-1))
  if (last?.type !== "turn.failed") return null
  const message = String(last.error?.message ?? "").trim()
  const { status, error } = parseEvent(message) ?? {}
  const evidence = String(error?.message ?? message)
  if (error?.code === "model_not_found") return { failure: "model", evidence }
  const failure = Number.isInteger(status) ? fromStatus(status) : ""
  return { failure: failure || "crashed", evidence: evidence || "Codex gave no reason" }
}

/**
 * `failure` is a key of the ledger's FAILURES, or null for a finished job.
 * `completed` means that the caller saw the job's product, such as a commit.
 * `spawnError` is the error code when the process could not start.
 * `stopped` is "stalled" or "overtime" when btrain ended the process.
 */
export function classifyRun({ executable, exitCode = null, spawnError = "", stdout = "", stderr = "", stopped = null, completed = false }, now) {
  const provider = providerOf(executable)
  // However the run ended, the usage that it paid for stays paid.
  const paid = provider === "claude" && stdout.split("\n").some((line) => limitEvent(line)?.rate_limit_info?.isUsingOverage === true)
  const answer = (failure, { evidence = "", resetAt = null, denied = [] } = {}) =>
    ({ failure, provider, resetAt, denied, evidence: evidence.slice(0, 300), ...(paid ? { paid } : {}) })

  if (spawnError === "ENOENT" || (exitCode === 127 && !stdout.trim())) return answer("missing", { evidence: "the runner was not found" })

  if (provider !== "claude") {
    const quota = classifyProviderQuota({
      executable: path.basename(String(executable ?? "")), exitCode, timedOut: Boolean(stopped), providerStderr: stderr, providerEvents: stdout,
    })
    if (quota) return answer("quota", { evidence: quota.excerpt, resetAt: provider === "codex" ? codexReset(quota.excerpt, now) : null })
    if (stopped) return answer(stopped, { evidence: "btrain stopped the job" })
    const failed = provider === "codex" ? codexFailure(stdout) : null
    if (failed) return answer(failed.failure, failed)
    return completed ? answer(null) : answer("crashed", { evidence: `exit ${exitCode} without a result` })
  }

  const last = finalEvent(stdout)
  if (last?.type === "system" && last.subtype === "api_retry") {
    const failure = fromStatus(last.error_status ?? null)
    if (failure) return answer(failure, { evidence: `retrying after ${last.error_status ?? "no response"}` })
  }
  const api = apiFailure(last, exitCode, now)
  if (api) return answer(api.failure, api)
  if (stopped) return answer(stopped, { evidence: "btrain stopped the job" })

  const denials = last?.type === "result" && Array.isArray(last.permission_denials)
    ? last.permission_denials.filter((denial) => denial?.tool_name) : []
  const denied = [...new Set(denials.map(({ tool_name: tool, tool_input: input }) =>
    `${tool}: ${input?.command ?? input?.file_path ?? ""}`.slice(0, 200)))]
  // A commit alone does not show that the builder had finished.
  if (completed && exitCode === 0 && last?.type === "result" && last.is_error !== true) return answer(null, { denied })
  if (denied.length) return answer("denied", { denied, evidence: denied[0] })
  return answer("crashed", { evidence: `exit ${exitCode} without a finished slice` })
}
