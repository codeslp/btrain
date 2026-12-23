// Spec 029: what every kind of factory job shares.

import { randomUUID } from "node:crypto"
import fs from "node:fs/promises"
import path from "node:path"
import { processIdentity } from "./process.mjs"

const TAIL_BYTES = 1024 * 1024
const PROVIDER_FAILURES = ["quota", "auth", "connection", "missing"]

export const jobDir = (runDir, job) => path.join(runDir, "jobs", job)
/** The folder that holds the provider record and every run. */
export const factoryRootOf = (runDir) => path.dirname(path.dirname(runDir))

/** Only these inherited values reach a worker, so no API key or token does. */
export function workerEnv(env, extra = {}) {
  const kept = Object.entries(env).filter(([name]) =>
    ["PATH", "HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "LANG", "TERM"].includes(name) || name.startsWith("LC_"))
  return { ...Object.fromEntries(kept), ...extra }
}

export async function readTail(file) {
  const handle = await fs.open(file, "r")
  try {
    const { size } = await handle.stat()
    const buffer = Buffer.alloc(Math.min(size, TAIL_BYTES))
    await handle.read(buffer, 0, buffer.length, size - buffer.length)
    return buffer.toString("utf8")
  } finally {
    await handle.close()
  }
}

export const readJobFile = async (runDir, job, name) => {
  try {
    return JSON.parse(await fs.readFile(path.join(jobDir(runDir, job), name), "utf8"))
  } catch (error) {
    if (error.code === "ENOENT") return {}
    throw error
  }
}

export const failed = (job, failure, evidence, rest = {}) => ({
  event: { type: "job-ended", job, outcome: "failed", failure, evidence: evidence.slice(0, 300), ...(rest.head ? { head: rest.head } : {}) },
  feedback: rest.feedback ?? evidence,
})

/** What the provider record needs to know about a run, or nothing. */
export const providerReports = ({ failure, provider, evidence, resetAt }) =>
  (PROVIDER_FAILURES.includes(failure) && provider ? [{ provider, reason: failure, evidence, resetAt }] : [])

/** Take the job for this process. Only the first caller succeeds. */
export async function claimJob(dir) {
  await fs.mkdir(dir, { recursive: true, mode: 0o700 })
  const draft = path.join(dir, `claim-${randomUUID()}.tmp`)
  await fs.writeFile(draft, JSON.stringify(await processIdentity(process.pid)), { mode: 0o600 })
  try {
    // A link appears with its content or not at all.
    await fs.link(draft, path.join(dir, "claim.json"))
    return true
  } catch (error) {
    if (error.code === "EEXIST") return false
    throw error
  } finally {
    await fs.rm(draft, { force: true })
  }
}

/** Ask the wrapper to end its job for this reason: "stalled" or "stopped". */
export const askToStop = (runDir, job, reason) => fs.writeFile(path.join(jobDir(runDir, job), "stop"), reason, { mode: 0o600 })
export const stopReason = (dir) => fs.readFile(path.join(dir, "stop"), "utf8").catch(() => "")
