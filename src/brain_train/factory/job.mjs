// Spec 029: what every kind of factory job shares.

import { randomUUID } from "node:crypto"
import { createReadStream } from "node:fs"
import fs from "node:fs/promises"
import path from "node:path"
import { createInterface } from "node:readline"
import { writeJsonAtomic } from "../slack/outbox.mjs"
import { limitEvent } from "./classify.mjs"
import { endGroup, processIdentity, stopDetached, stopGroup } from "./process.mjs"

const TAIL_BYTES = 1024 * 1024
export const PROVIDER_FAILURES = ["quota", "auth", "connection", "missing", "model", "billing"]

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

/** The end of a program's output, after every usage report that came before it. */
export async function readOutput(file) {
  const limits = []
  for await (const line of createInterface({ input: createReadStream(file), crlfDelay: Infinity })) {
    if (limitEvent(line)) limits.push(line)
  }
  return [...limits, await readTail(file)].join("\n")
}

export const readJobFile = async (runDir, job, name) => {
  try {
    return JSON.parse(await fs.readFile(path.join(jobDir(runDir, job), name), "utf8"))
  } catch (error) {
    if (error.code === "ENOENT") return {}
    // A power loss can leave an empty file.
    if (error instanceof SyntaxError) return { damaged: true }
    throw error
  }
}

/** Keep the identity of each program that a job starts, so that any later process can stop it. */
export const recordPrograms = (dir) => ({
  onStart: async (pid) => {
    await writeJsonAtomic(path.join(dir, "process.json"), await processIdentity(pid))
    if (await stopReason(dir)) throw new Error("The job was stopped.")
  },
  onDetached: (identities) => writeJsonAtomic(path.join(dir, "detached.json"), identities),
})

/** Stop the programs of a job. With `ask`, they get time to save their work. */
export async function stopPrograms(runDir, job, { ask = false } = {}) {
  await (ask ? endGroup : stopGroup)(await readJobFile(runDir, job, "process.json"))
  const detached = await readJobFile(runDir, job, "detached.json")
  if (Array.isArray(detached)) await stopDetached(detached)
}

export const failed = (job, failure, evidence, rest = {}) => ({
  event: { type: "job-ended", job, outcome: "failed", failure, evidence: evidence.slice(0, 300), ...(rest.head ? { head: rest.head } : {}) },
  feedback: rest.feedback ?? evidence,
  ...(rest.summary ? { summary: rest.summary } : {}),
})

/** What the provider record needs to know about a run, or nothing. */
export const providerReports = ({ failure, provider, evidence, resetAt, paid }) => (paid
  ? [{ provider, reason: "billing", evidence: "The run used paid extra usage." }]
  : PROVIDER_FAILURES.includes(failure) && provider ? [{ provider, reason: failure, evidence, resetAt }] : [])

/** Take the job for this process. Only the first caller succeeds. */
export async function claimJob(dir) {
  await fs.mkdir(dir, { recursive: true, mode: 0o700 })
  const draft = path.join(dir, `claim-${randomUUID()}.tmp`)
  const handle = await fs.open(draft, "wx", 0o600)
  try {
    await handle.writeFile(JSON.stringify(await processIdentity(process.pid)))
    await handle.sync()
  } finally {
    await handle.close()
  }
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
