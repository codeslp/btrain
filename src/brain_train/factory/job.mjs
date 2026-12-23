// Spec 029: what every kind of factory job shares.

import fs from "node:fs/promises"
import path from "node:path"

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
