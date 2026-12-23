import { execFile, spawn } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import fs from "node:fs/promises"
import { lockOrigin, machineIdentity } from "./machine-identity.mjs"
import { exited } from "./request-lock.mjs"
import path from "node:path"
import { promisify } from "node:util"
import { digest } from "./continuity.mjs"
import { VERDICT_DONE_FILE_ENV } from "./verdict-return.mjs"

const exec = promisify(execFile)
const schema = 1
const maxAge = 24 * 60 * 60 * 1000
const hash = data => createHash("sha256").update(data).digest("hex")

function stoppedLocally(holder, self) {
  return lockOrigin(holder, self) === "local" && Number.isSafeInteger(holder.pid) &&
    holder.pid > 0 && holder.pid <= 2147483647 && exited(holder.pid)
}

// The review permission set already permits these two commands. Do not
// turn btrain review into an arbitrary shell or execute text from a packet.
export function checkCommand(argv) {
  if (argv.length === 2 && argv[0] === "npm" && argv[1] === "test") return argv
  if (argv[0] === "node" && argv[1] === "--test" && argv.slice(2).every(file =>
    /^[a-zA-Z0-9_./*-]+$/.test(file) && !file.startsWith("-") && !path.isAbsolute(file)
    && !file.split("/").includes("..") && /\.(?:[cm]?js|ts)$/.test(file))) return argv
  throw new Error("Use btrain review check --lane <id> [--fresh] -- npm test or -- node --test [test files].")
}

export function pendingChecks(events, { requestId, attemptId }, actor) {
  const checks = new Map()
  for (const { type, details, actor: author } of events) {
    if (author !== actor || !requestId || details?.requestId !== requestId) continue
    if (type === "review-check-started") {
      try {
        const argv = checkCommand(details.argv)
        checks.set(details.checkId, { argv, state: "incomplete" })
      } catch { continue }
    } else if (type === "review-check-finished" && checks.has(details.checkId)) {
      checks.get(details.checkId).state = details.aborted ? "incomplete" : details.code === 0 ? "verify before reuse" : "failed"
    }
    if (details.attemptId === attemptId) checks.delete(details.checkId)
  }
  return [...checks.values()]
}

async function executable(name) {
  if (name === "node") return process.execPath
  for (const dir of (process.env.PATH || "").split(path.delimiter)) {
    const file = path.resolve(dir, name)
    try {
      await fs.access(file, fs.constants.X_OK)
      return file
    } catch {}
  }
  throw new Error("npm is unavailable")
}

// Hash actual working bytes, including untracked and ignored inputs such as
// .env and installed dependencies. Only volatile collaboration state is out.
async function tree(cwd, home) {
  const git = async args => (await exec("git", args, { cwd, maxBuffer: 16 * 1024 * 1024 })).stdout
  const head = (await git(["rev-parse", "--verify", "HEAD"])).trim()
  const excluded = [".btrain/", ".claude/collab/", ".claude/worktrees/", ".zvec-grep/",
    "agentchattr/.venv/", "agentchattr/data/", "agentchattr/uploads/", "data/agentchattr_log.jsonl", "data/claude_queue.jsonl"]
  const files = await git(["ls-files", "-z", "--cached", "--others", ...excluded.map(entry => "--exclude=/" + entry)])
  const inputs = createHash("sha256")
  let size = 0
  for (const file of files.split("\0").filter(Boolean).sort()) {
    if (file.startsWith(".claude/collab/HANDOFF") || file.startsWith(".claude/worktrees/") || file.includes("\ufffd")) return null
    const absolute = path.join(cwd, file)
    if (home.startsWith(cwd + path.sep) && absolute.startsWith(home + path.sep)) continue
    const info = await fs.lstat(absolute)
    let value
    if (info.isSymbolicLink()) {
      const target = await fs.realpath(absolute)
      const targetInfo = await fs.stat(target)
      size += targetInfo.size
      if (!target.startsWith(cwd + path.sep) || size > 256 * 1024 * 1024) return null
      if (targetInfo.isFile()) value = [target, hash(await fs.readFile(target))]
      else if (targetInfo.isDirectory() && target === path.join(cwd, "node_modules")) {
        // A dependency can link back to the dependency root. Its contents
        // are already in the scan, so fingerprint the link without recursion.
        value = [target, await fs.readlink(absolute)]
      } else return null
    } else {
      size += info.size
      if (!info.isFile() || size > 256 * 1024 * 1024) return null
      value = hash(await fs.readFile(absolute))
    }
    inputs.update(JSON.stringify([file, info.mode, value]))
  }
  return { head, inputs: inputs.digest("hex") }
}

export async function fingerprint({ cwd, home, binary, env, argv, head }) {
  try {
    const source = await tree(cwd, home)
    if (!source || head !== source.head) return null
    const toolchain = digest([process.platform, process.arch, process.versions, process.execPath,
      hash(await fs.readFile(process.execPath)), binary, hash(await fs.readFile(binary))])
    const environment = digest(Object.entries(env).sort(([a], [b]) => a.localeCompare(b)))
    return { ...source, toolchain, environment, cwd, argv }
  } catch {
    // A missing input, submodule, unreadable checkout or unborn head can
    // still be tested, but its evidence cannot satisfy a future check.
    return null
  }
}

export async function reusable({ previous, source, directory, requestId, actor, now = Date.now() }) {
  if (!source || previous?.type !== "review-check-finished") return false
  const { evidence, finishedAt, code } = previous.details
  if (code !== 0 || !/^[0-9a-f]{64}$/.test(evidence)) return false
  const age = now - Date.parse(finishedAt)
  if (!(age >= 0 && age < maxAge)) return false
  try {
    const bytes = await fs.readFile(path.join(directory, evidence + ".json"))
    if (hash(bytes) !== evidence) return false
    const receipt = JSON.parse(bytes)
    return receipt.schema === schema && receipt.requestId === requestId
      && receipt.actor === actor && receipt.code === 0 && receipt.finishedAt === finishedAt
      && receipt.attemptId === previous.details.attemptId && digest(source) === digest(receipt.source)
  } catch { return false }
}

async function execute(binary, args, cwd, env, deadline) {
  const remaining = Date.parse(deadline) - Date.now()
  if (!(remaining > 0)) throw new Error("Review deadline expired.")
  const child = spawn(binary, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"], timeout: remaining })
  const output = createHash("sha256")
  for (const channel of ["stdout", "stderr"]) {
    child[channel].on("data", data => {
      output.update(data)
      process[channel].write(data)
    })
  }
  const code = await new Promise((resolve, reject) => {
    child.once("error", reject)
    child.once("close", status => resolve(status ?? 1))
  })
  return { code, outputDigest: output.digest("hex") }
}

// transaction() validates identity, active attempt, head and policy under
// the handoff lock. Never hold that lock while hashing or running tests.
export async function runCheck({ repoRoot, home, argv, actor, fresh, transaction }) {
  checkCommand(argv)
  const cwd = await fs.realpath(repoRoot)
  home = await fs.realpath(home).catch(() => home)
  const binary = await executable(argv[0])
  const directory = path.join(home, "review-evidence")
  const checkId = digest([cwd, argv])
  const env = { ...process.env }
  let command = argv
  delete env.BTRAIN_PEER_REVIEW_ROUND
  // Per-run, like the round: it would change every fingerprint, and a check
  // command is not a verdict command.
  delete env[VERDICT_DONE_FILE_ENV]
  delete env.NODE_TEST_CONTEXT
  env.BTRAIN_REPO = cwd
  // Match this project's npm test environment for individual Node files.
  // Only use the preloader shipped with this CLI, never an arbitrary import.
  if (argv[0] === "node") {
    const preload = "test/helpers/git-test-env.mjs"
    const shipped = await fs.readFile(new URL("../../../" + preload, import.meta.url)).catch(() => null)
    const local = await fs.readFile(path.join(cwd, preload)).catch(() => null)
    if (shipped && local?.equals(shipped)) {
      command = ["node", "--import", "./" + preload, ...argv.slice(1)]
      for (const key of ["BTRAIN_AGENT", "BRAIN_TRAIN_AGENT", "BTRAIN_LANE", "BTRAIN_LANE_LOCKED",
        "BTRAIN_REPO", "BTRAIN_LOOP_ACTIVE", "BTRAIN_PEER_REVIEW"]) delete env[key]
    }
  }
  const readSource = head => fingerprint({ cwd, home, binary, env, argv: command, head })
  const { head } = await transaction(({ lane }) => ({ head: lane.reviewHead }))
  const source = await readSource(head)
  const runId = randomUUID()
  const self = await machineIdentity()
  // verifyAttempt pins the actor under the transaction lock. A changed
  // reviewer cannot write or finish a check for this attempt.
  const latestCheck = (events, requestId) => events.findLast(e => e.details?.checkId === checkId
    && e.details.requestId === requestId && (e.type === "review-check-started" || e.type === "review-check-finished"))
  const start = await transaction(async ({ events, append, attempt }) => {
    const previous = latestCheck(events, attempt.requestId)
    // The start is the reservation. A fresh check skips the cache, but
    // only proof of a local exit releases an unfinished reservation.
    if (previous?.type === "review-check-started" && previous.details.attemptId === attempt.attemptId &&
        !stoppedLocally(previous.details, self)) {
      throw new Error("Check already started in this attempt. Wait for it to finish or retry once its local process has exited.")
    }
    if (!fresh && await reusable({ previous, source, directory, requestId: attempt.requestId, actor })) {
      await append("review-check-reused", { checkId, evidence: previous.details.evidence })
      return null
    }
    const startedAt = new Date().toISOString()
    await append("review-check-started", { runId, checkId, startedAt, argv, pid: process.pid, ...self })
    return { ...attempt, startedAt }
  })
  if (!start) {
    console.log("Reused verified check: " + argv.join(" "))
    return 0
  }
  // A failed launch or evidence write must not leave this attempt blocked.
  // If the attempt itself is gone, only its successor can retry the check.
  const current = ({ events, attempt }) => {
    const latest = latestCheck(events, attempt.requestId)
    return attempt.attemptId === start.attemptId && latest?.type === "review-check-started"
      && latest.details.runId === runId
  }
  let result, stable
  try {
    result = await execute(binary, command.slice(1), cwd, env, start.deadline)
    const finishedAt = new Date().toISOString()
    stable = source && digest(source) === digest(await readSource(head))
    const receipt = JSON.stringify({
      schema, ...start, checkId, actor, runId, source: stable ? source : null, ...result, finishedAt,
    })
    const evidence = hash(receipt)
    await fs.mkdir(directory, { recursive: true, mode: 0o700 })
    await transaction(async context => {
      if (!current(context)) throw new Error("Check was superseded.")
      const file = path.join(directory, evidence + ".json")
      await fs.writeFile(file, receipt, { flag: "wx", mode: 0o600 })
      try {
        await context.append("review-check-finished", { runId, checkId, finishedAt, code: result.code, evidence })
      } catch (error) {
        await fs.rm(file, { force: true })
        throw error
      }
    })
  } catch (error) {
    await transaction(async context => {
      if (current(context)) {
        await context.append("review-check-finished", { runId, checkId, finishedAt: new Date().toISOString(), code: 1, aborted: true })
      }
    }).catch(() => {})
    throw error
  }
  console.log((stable && result.code === 0 ? "Saved verified check: " : "Check not reusable: ") + argv.join(" "))
  return result.code
}
