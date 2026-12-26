// Spec 030 FR-007-FR-009: the commands that an agent's program did not permit.
//
// Only events that the program itself writes about its permission decisions
// count. A worker's words and a command's output are inside other events, so
// they can never look like one. The whole output is read, because btrain stops
// a reviewer after its verdict and then no summary is written at the end.

import { createReadStream } from "node:fs"
import fs from "node:fs/promises"
import path from "node:path"
import readline from "node:readline"
import { needsIn } from "./checks.mjs"
import { providerOf } from "./classify.mjs"
import { jobDir } from "./job.mjs"

// The job's folder keeps the full output. This keeps one event small.
const MAX_IN_EVENT = 200
const NO_LIST = "its program does not report refused commands"

const textOf = (input) => String(input?.command ?? input?.file_path ?? input?.path ?? input?.pattern ?? "")
const flat = (text) => String(text ?? "").replace(/[\s\p{Cc}]+/gu, " ").trim()
const describe = (text) => flat(text).slice(0, 300)

/**
 * What a session's program decided about each tool call that ended:
 * `{ tool, text, refused }`. `unread` says why the list may not be complete.
 */
export async function readSession(file) {
  const asked = new Map()
  const answered = new Set()
  const refused = new Map()
  let tools = []
  let [known, unread, bad] = [false, "", 0]
  // The last line can be cut off, so a bad line counts only when another follows.
  for await (const line of readline.createInterface({ input: createReadStream(file), crlfDelay: Infinity })) {
    if (!line.trim()) continue
    if (bad) unread = "a part of its output is damaged"
    let event
    try { event = JSON.parse(line) } catch { bad += 1; continue }
    const parts = Array.isArray(event?.message?.content) ? event.message.content : []
    if (event?.type === "system" && event.subtype === "init") {
      known = true
      if (Array.isArray(event.tools)) tools = event.tools.map(String)
    }
    if (event?.type === "assistant") for (const part of parts) if (part?.type === "tool_use") asked.set(part.id, { tool: String(part.name), text: textOf(part.input) })
    if (event?.type === "user") for (const part of parts) if (part?.type === "tool_result") answered.add(part.tool_use_id)
    if (event?.type === "system" && event.subtype === "permission_denied") {
      if (event.tool_use_id && event.tool_name) refused.set(event.tool_use_id, { tool: String(event.tool_name), text: "" })
      else unread = "a refusal has an unknown form"
    }
    if (event?.type === "result") {
      for (const denial of Array.isArray(event.permission_denials) ? event.permission_denials : []) {
        if (!denial?.tool_name) unread = "a refusal has an unknown form"
        else refused.set(denial.tool_use_id ?? `summary-${refused.size}`, { tool: String(denial.tool_name), text: textOf(denial.tool_input) })
      }
    }
  }
  if (!known) unread = "its output has an unknown form"
  return {
    tools, unread,
    decisions: [
      ...[...refused].map(([id, { tool, text }]) => ({ tool, text: asked.get(id)?.text || text, refused: true })),
      ...[...asked].filter(([id]) => answered.has(id) && !refused.has(id)).map(([, call]) => ({ ...call, refused: false })),
    ],
  }
}

/** Refused commands in one program's output, all its decisions, and why these may not be complete, or "". */
export async function readRefusals(file, executable) {
  if (providerOf(executable) !== "claude") return { commands: [], decisions: [], unread: NO_LIST }
  const { decisions, unread } = await readSession(file)
  return { commands: decisions.filter(({ refused }) => refused).map(({ tool, text }) => ({ tool, action: describe(text) })), decisions, unread }
}

/** Every program that a job started: `[file, executable]`. */
async function outputsOf(dir) {
  const attempts = path.join(dir, "attempts")
  const names = (await fs.readdir(attempts).catch(() => [])).sort()
  const outputs = await Promise.all(names.map(async (name) => [path.join(attempts, name, "stdout"), await fs.readFile(path.join(attempts, name, "name"), "utf8").catch(() => "")]))
  const own = path.join(dir, "output.jsonl")
  return [...await fs.access(own).then(() => [[own, "claude"]], () => []), ...outputs]
}

/** The needs that this job tried to meet and never could (FR-011). */
function blockedNeeds(decisions, needs) {
  const tries = decisions.filter(({ tool }) => tool === "Bash").map((entry) => ({ ...entry, needs: needsIn(entry.text, needs) }))
  const met = new Set(tries.filter(({ refused }) => !refused).flatMap((entry) => entry.needs))
  const blocked = new Map()
  for (const { text } of tries.filter(({ refused }) => refused)) {
    for (const need of needsIn(text, needs)) {
      if (met.has(need)) continue
      const entry = blocked.get(need) ?? { need, tries: 0, example: describe(text) }
      entry.tries += 1
      blocked.set(need, entry)
    }
  }
  return [...blocked.values()]
}

/**
 * What to add to the event that ends `job`: `{ refusals }`, or nothing when the
 * job started no agent. It never throws, because a record may not fail a job.
 */
export async function jobRefusals(runDir, job, needs = []) {
  try {
    const commands = []
    const decisions = []
    const unread = new Set()
    const outputs = await outputsOf(jobDir(runDir, job))
    for (const [file, executable] of outputs) {
      const found = await readRefusals(file, executable).catch((error) => ({ commands: [], decisions: [], unread: `its output could not be read (${error.code ?? error.message})` }))
      commands.push(...found.commands)
      decisions.push(...found.decisions)
      if (found.unread) unread.add(found.unread)
    }
    const blocked = blockedNeeds(decisions, needs)
    // Say which need a command was for, so that the reason of a stop can be named.
    for (const command of blocked.length ? commands.slice(0, MAX_IN_EVENT) : []) {
      const need = blocked.find((entry) => needsIn(command.action, needs).includes(entry.need))?.need
      if (need) command.need = need
    }
    return outputs.length ? { refusals: { total: commands.length, commands: commands.slice(0, MAX_IN_EVENT), blocked, unread: [...unread].join("; ") } } : {}
  } catch (error) {
    return { refusals: { total: 0, commands: [], blocked: [], unread: `the job's folder could not be read (${error.code ?? error.message})` } }
  }
}

export const roleOf = (kind) => (["review", "debt"].includes(kind) ? "reviewer" : "builder")

// Ways in which a job ends early that a refused command can cause.
const UNFINISHED = new Set(["denied", "question", "crashed", "stalled", "overtime"])

/** The refused commands that the job itself named as its reason to stop. */
function namedCauses(job, commands) {
  const reason = flat(job.evidence)
  const isNamed = ({ tool, action }) => (job.failure === "denied" ? reason.startsWith(flat(`${tool}: ${action}`).slice(0, 150)) : job.failure === "question" && action.split(" ").length > 1 && reason.includes(action.split(" ").slice(0, 2).join(" ")))
  const causes = commands.filter((command) => command.action && isNamed(command)).map(({ action, need }) => ({ need: need ?? action, example: action }))
  return causes.filter(({ need }, index) => causes.findIndex((other) => other.need === need) === index).map((cause) => ({ ...cause, tries: causes.filter(({ need }) => need === cause.need).length }))
}

/**
 * FR-010-FR-012: refusals by project, role and need. `stopped` jobs could not
 * finish. `weakened` jobs finished without something that the role needs.
 * `unclear` counts the other refusals in jobs that did not finish, and `minor`
 * those in jobs that did.
 */
export function findBlockers(state) {
  const groups = new Map()
  const totals = new Map()
  const unread = new Map()
  let [minor, unclear] = [0, 0]
  for (const { job, kind, feature, total, commands, blocked, unread: why } of state.refusals) {
    const { repo } = state.features[feature]
    const role = roleOf(kind)
    const place = `${repo} ${role}`
    totals.set(place, (totals.get(place) ?? 0) + 1)
    if (why) unread.set(why, (unread.get(why) ?? 0) + 1)
    const { failure } = state.jobs[job]
    const causes = namedCauses(state.jobs[job], commands)
    // A job is also denied when it changed files outside its slice.
    const stopped = UNFINISHED.has(failure) && (failure !== "denied" || causes.length > 0)
    const isCause = (need) => stopped && (!causes.length || causes.some((cause) => cause.need === need))
    const needs = [...blocked, ...causes.filter(({ need }) => !blocked.some((entry) => entry.need === need))]
    // One command can have two needs, so this never goes below zero.
    const rest = Math.max(0, total - needs.reduce((sum, { tries }) => sum + tries, 0))
    if (stopped) unclear += rest
    else minor += rest
    for (const { need, example } of needs) {
      const key = `${place} ${need}`
      const group = groups.get(key) ?? { repo, role, need, effect: "weakened", jobs: 0, place, example }
      group.jobs += 1
      // Keep the example of the job that stopped.
      if (isCause(need) && group.effect !== "stopped") Object.assign(group, { effect: "stopped", example })
      groups.set(key, group)
    }
  }
  const rank = ({ effect }) => (effect === "stopped" ? 0 : 1)
  return {
    groups: [...groups.values()].map(({ place, ...group }) => ({ ...group, of: totals.get(place) })).sort((a, b) => rank(a) - rank(b) || b.jobs - a.jobs),
    minor, unclear, unread: [...unread].map(([reason, jobs]) => ({ reason, jobs })),
  }
}

/** FR-013: what the reviewer of this commit was not able to run. */
export function notRunBy(state, { feature, head }) {
  const last = Object.values(state.jobs).findLast((job) => job.kind === "review" && job.feature === feature && job.head === head && job.outcome === "completed")
  // A verdict can come from an earlier job that died after it.
  const made = last?.recoveredFrom ?? last?.job
  return state.refusals.find(({ job }) => job === made)?.blocked.map(({ need }) => need) ?? []
}
