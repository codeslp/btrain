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
import { providerOf } from "./classify.mjs"
import { jobDir } from "./job.mjs"

// The job's folder keeps the full output. This keeps one event small.
const MAX_IN_EVENT = 200
const NO_LIST = "its program does not report refused commands"

const describe = (input) => String(input?.command ?? input?.file_path ?? input?.path ?? input?.pattern ?? "").replace(/[\s\p{Cc}]+/gu, " ").trim().slice(0, 300)

/** Refused commands in one program's output, and why the list may not be complete, or "". */
export async function readRefusals(file, executable) {
  if (providerOf(executable) !== "claude") return { commands: [], unread: NO_LIST }
  const asked = new Map()
  const refused = new Map()
  let [known, unread, bad] = [false, "", 0]
  // The last line can be cut off, so a bad line counts only when another follows.
  for await (const line of readline.createInterface({ input: createReadStream(file), crlfDelay: Infinity })) {
    if (!line.trim()) continue
    if (bad) unread = "a part of its output is damaged"
    let event
    try { event = JSON.parse(line) } catch { bad += 1; continue }
    if (event?.type === "system" && event.subtype === "init") known = true
    if (event?.type === "assistant" && Array.isArray(event.message?.content)) {
      for (const part of event.message.content) if (part?.type === "tool_use") asked.set(part.id, describe(part.input))
    }
    if (event?.type === "system" && event.subtype === "permission_denied") {
      if (event.tool_use_id && event.tool_name) refused.set(event.tool_use_id, { tool: String(event.tool_name) })
      else unread = "a refusal has an unknown form"
    }
    if (event?.type === "result") {
      for (const denial of Array.isArray(event.permission_denials) ? event.permission_denials : []) {
        if (!denial?.tool_name) unread = "a refusal has an unknown form"
        else refused.set(denial.tool_use_id ?? `summary-${refused.size}`, { tool: String(denial.tool_name), action: describe(denial.tool_input) })
      }
    }
  }
  if (!known) unread = "its output has an unknown form"
  return { commands: [...refused].map(([id, { tool, action }]) => ({ tool, action: asked.get(id) || action || "" })), unread }
}

/** Every program that a job started: `[file, executable]`. */
async function outputsOf(dir) {
  const attempts = path.join(dir, "attempts")
  const names = (await fs.readdir(attempts).catch(() => [])).sort()
  const outputs = await Promise.all(names.map(async (name) => [path.join(attempts, name, "stdout"), await fs.readFile(path.join(attempts, name, "name"), "utf8").catch(() => "")]))
  const own = path.join(dir, "output.jsonl")
  return [...await fs.access(own).then(() => [[own, "claude"]], () => []), ...outputs]
}

/**
 * What to add to the event that ends `job`: `{ refusals }`, or nothing when the
 * job started no agent. It never throws, because a record may not fail a job.
 */
export async function jobRefusals(runDir, job) {
  try {
    const commands = []
    const unread = new Set()
    const outputs = await outputsOf(jobDir(runDir, job))
    for (const [file, executable] of outputs) {
      const found = await readRefusals(file, executable).catch((error) => ({ commands: [], unread: `its output could not be read (${error.code ?? error.message})` }))
      commands.push(...found.commands)
      if (found.unread) unread.add(found.unread)
    }
    return outputs.length ? { refusals: { total: commands.length, commands: commands.slice(0, MAX_IN_EVENT), unread: [...unread].join("; ") } } : {}
  } catch (error) {
    return { refusals: { total: 0, commands: [], unread: `the job's folder could not be read (${error.code ?? error.message})` } }
  }
}
