// Spec 029 FR-046-FR-053: what is going on in recent work, before a run.
//
// Everything here only reads. It never runs `btrain handoff --lane`, because
// that picks up a review. What it finds is evidence, not permission.

import { execFile } from "node:child_process"
import { createReadStream, existsSync } from "node:fs"
import fs from "node:fs/promises"
import path from "node:path"
import readline from "node:readline"
import { promisify } from "node:util"
import { readAllLaneStates, readProjectConfig } from "../core.mjs"
import { pathsOverlap } from "./charter.mjs"
import { readLedger } from "./ledger.mjs"
import { isFixed, problemFate } from "./problems.mjs"

const HOUR_MS = 3_600_000
const LIVE_MS = 2 * HOUR_MS
const SNIPPET = 160
const PARALLEL = 6
const CLOSED = new Set(["", "idle", "resolved"])
const WAITING = { "needs-review": "It waits for a review", "ready-for-pr": "It is approved and needs a pull request", "pr-review": "Its pull request is open", "ready-to-merge": "It is ready to merge" }
export const GROUPS = {
  finish: "Finish first",
  continue: "Can continue",
  leave: "Leave alone",
  landed: "Looks finished",
}

export const PULL_FIELDS = "number,title,headRefName,isDraft,mergeStateStatus,updatedAt"

const exec = promisify(execFile)
/** Resolves to { ok, out, err }. A failed command is a fact, not an exception. */
export async function runCommand(program, args, cwd) {
  try {
    const { stdout } = await exec(program, args, { cwd, timeout: 30_000, maxBuffer: 16_000_000, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } })
    return { ok: true, out: stdout.trim(), err: "" }
  } catch (error) {
    return { ok: false, out: "", err: String(error.stderr || error.message).trim() }
  }
}

export async function mapLimit(items, work) {
  const results = new Array(items.length)
  let next = 0
  await Promise.all(Array.from({ length: Math.min(PARALLEL, items.length) }, async () => {
    while (next < items.length) { const at = next++; results[at] = await work(items[at]) }
  }))
  return results
}

const oneLine = (value) => String(value ?? "").replace(/\s+/g, " ").trim().slice(0, SNIPPET)

/** Session files changed in the period. What cannot be read becomes a note. */
async function recentFiles(folder, since, notes) {
  let entries
  try { entries = await fs.readdir(folder, { withFileTypes: true }) } catch (error) {
    if (error.code !== "ENOENT") notes.push(`Sessions in ${folder} could not be read, so a live one may be missing`)
    return []
  }
  const found = await mapLimit(entries, async (entry) => {
    const file = path.join(folder, entry.name)
    // Work of a subagent belongs to the session that started it.
    if (entry.isDirectory()) return entry.name === "subagents" ? [] : recentFiles(file, since, notes)
    if (!entry.isFile() || !entry.name.endsWith(".jsonl")) return []
    const stat = await fs.stat(file).catch(() => null)
    return stat && stat.mtimeMs >= since ? [{ file, last: stat.mtimeMs }] : []
  })
  return found.flat()
}

async function readLines(file, use) {
  const lines = readline.createInterface({ input: createReadStream(file, "utf8"), crlfDelay: Infinity })
  for await (const line of lines) {
    // Tool output fills most of a session file. Do not parse those lines.
    if (!/"(?:user|user_message|UserMessage|session_meta|ai-title|custom-title)"/.test(line)) continue
    let row
    try { row = JSON.parse(line) } catch { continue }
    use(row)
  }
}

const typedText = (content) => typeof content === "string" ? content
  : Array.isArray(content) ? content.filter(({ type }) => type === "text").map(({ text }) => text).join(" ") : ""

// The apps wrap some things that the owner typed, and add blocks of their own.
const TYPED_BLOCK = /<\/?(?:command-name|command-args|bash-input|send_user_message_question_reply)\b[^>]*>/g
const APP_BLOCK = /<([a-z][\w-]*)\b[^>]*>[\s\S]*?<\/\1>/g

function noteMessage(session, text) {
  const said = oneLine(text.replace(TYPED_BLOCK, " ").replace(APP_BLOCK, " "))
  if (!said || /^<[a-z][\w-]*>/.test(said)) return
  session.messages += 1
  session.first ||= said
  session.latest = said
}

async function readClaude({ file, last }) {
  const session = { tool: "claude", id: path.basename(file, ".jsonl"), last, cwd: "", title: "", messages: 0, first: "", latest: "", automated: false }
  await readLines(file, (row) => {
    session.cwd = row.cwd || session.cwd
    session.title = row.customTitle || row.aiTitle || session.title
    if (row.entrypoint?.startsWith("sdk")) session.automated = true
    if (row.origin?.kind && row.origin.kind !== "human") return
    if (row.type === "user" && !row.isMeta && !row.toolUseResult && !row.isCompactSummary) noteMessage(session, typedText(row.message?.content))
  })
  return session
}

async function readCodex({ file, last }) {
  const session = { tool: "codex", id: path.basename(file, ".jsonl").slice(-36), last, cwd: "", title: "", messages: 0, first: "", latest: "", automated: false }
  await readLines(file, ({ type, payload }) => {
    if (type === "session_meta") {
      session.cwd ||= payload?.cwd ?? ""
      if (payload?.source === "exec" || typeof payload?.source === "object") session.automated = true
    }
    // Older versions wrote user_message. Newer ones write a completed item.
    if (payload?.type === "user_message") noteMessage(session, payload.message ?? "")
    if (payload?.type === "item_completed" && payload.item?.type === "UserMessage") noteMessage(session, typedText(payload.item.content))
  })
  return session
}

/** Sessions that the owner used in the period, newest first. */
export async function collectSessions({ home, since, self = "", notes = [] }) {
  const read = (use) => (entry) => use(entry).catch(() => { notes.push(`The session file ${entry.file} could not be read, so a live session may be missing`); return null })
  const claude = await mapLimit(await recentFiles(path.join(home, ".claude", "projects"), since, notes), read(readClaude))
  const codex = await mapLimit(await recentFiles(path.join(home, ".codex", "sessions"), since, notes), read(readCodex))
  return [...claude, ...codex].filter((session) => session?.messages && !session.automated && session.id !== self).sort((a, b) => b.last - a.last)
}

// One project can have several spellings: a link, a slash at the end.
const realPath = (folder) => fs.realpath(folder).catch(() => path.resolve(folder))

/** Runs `gh` and reads its JSON. A bad answer is a failed one. */
async function askHost(run, args, project) {
  const answer = await run("gh", args, project)
  if (!answer.ok) return answer
  try { return { ok: true, value: JSON.parse(answer.out || "[]") } } catch { return { ok: false, err: "The answer was not JSON" } }
}

/** The main checkout that a session's folder belongs to, or "". */
export async function projectOf(folder, run) {
  let at = folder
  // A deleted worktree usually sat inside its project.
  while (at && !existsSync(at) && path.dirname(at) !== at) at = path.dirname(at)
  if (!at) return ""
  const { ok, out } = await run("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], at)
  return ok && path.basename(out) === ".git" ? realPath(path.dirname(out)) : ""
}

/** FR-049. "yes", "no" or "unknown", with the evidence. */
async function landing(lane, { project, base, host, offline, run }) {
  // Without a commit of its own a lane can look merged from the first minute.
  if (!lane.reviewHead || lane.reviewHead === lane.reviewBase) return { landed: "no", why: "" }
  const baseName = base.replace(/^origin\//, "")
  let head = lane.reviewHead
  // A lane's own branch can have commits that nobody has reviewed yet.
  if (lane.headBranch && lane.headBranch !== baseName) {
    const tip = await run("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${lane.headBranch}`], project)
    if (tip.ok && (await run("git", ["merge-base", "--is-ancestor", head, tip.out], project)).ok) head = tip.out
  }
  if (base && (await run("git", ["merge-base", "--is-ancestor", head, base], project)).ok) return { landed: "yes", why: `Its last commit is in ${base}` }
  // A squash merge leaves no trace in git, so only the code host can say no.
  if (!host || offline) return { landed: "unknown", why: "Merged pull requests were not checked" }
  const answer = await askHost(run, ["api", `repos/${host}/commits/${head}/pulls`], project)
  if (!answer.ok) {
    // The host does not have the commit, so no pull request there contains it.
    return /No commit found/i.test(answer.err) ? { landed: "no", why: "" } : { landed: "unknown", why: "Merged pull requests could not be read" }
  }
  const merged = answer.value.filter((pull) => pull.merged_at)
  const last = merged.find((pull) => !baseName || pull.base?.ref === baseName)
  if (last) return { landed: "yes", why: `Its last commit is in merged pull request ${last.number}` }
  return merged.length ? { landed: "unknown", why: `Pull request ${merged[0].number} was merged into ${merged[0].base?.ref}, not into ${baseName}` } : { landed: "no", why: "" }
}

/** FR-048: the first group that fits. */
export function groupLane({ status, landed, why, lastUpdated }, { liveSession, since, now }) {
  const waiting = WAITING[status]
  if (landed === "yes" && waiting) return { group: "landed", reason: `${why}, but btrain still shows ${status}` }
  // A lane in progress can hold a new round that is not committed yet.
  const note = landed === "no" || !why ? "" : `. ${why}`
  if (waiting) return { group: "finish", reason: waiting + note }
  if (liveSession) return { group: "leave", reason: `A session was active in this project ${Math.max(1, Math.round((now - liveSession.last) / 60_000))} minutes ago${note}` }
  const updated = Date.parse(lastUpdated)
  const old = !Number.isFinite(updated) || updated < since
  return { group: "continue", old, reason: `${status}${old ? ", with no change in this period" : ""}${note}` }
}

export async function readBtrain(project) {
  const config = await readProjectConfig(project)
  if (!config) return { lanes: [], base: "", note: "This project does not use btrain" }
  const lanes = await readAllLaneStates(project, config)
  if (!lanes) return { lanes: [], base: "", note: "Lanes are off in this project. Read its handoff by hand" }
  return { lanes: lanes.filter(({ status, archived }) => !archived && !CLOSED.has(status ?? "")), base: config.pr_flow?.base ?? "" }
}

export async function readProject(project, sessions, { offline, since, now, run, btrain, fields = PULL_FIELDS, unsaved = true }) {
  if (!existsSync(project)) return { project, sessions, lanes: [], pulls: null, unsaved: 0, notes: ["The folder does not exist"] }
  const notes = []
  const [{ lanes, base, note }, remote, dirty, originHead] = await Promise.all([
    btrain(project).catch((error) => { notes.push(`The lanes could not be read: ${oneLine(error.message)}`); return { lanes: [], base: "" } }),
    run("git", ["remote", "get-url", "origin"], project),
    unsaved ? run("git", ["status", "--porcelain"], project) : { out: "" },
    run("git", ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], project),
  ])
  if (note) notes.push(note)
  const host = remote.out.match(/github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?$/)?.[1] ?? ""
  const context = { project, base: base ? `origin/${base}` : originHead.out, host, offline, run }
  let pulls = null
  if (host && !offline) {
    const answer = await askHost(run, ["pr", "list", "--repo", host, "--state", "open", "--limit", "50", "--json", fields], project)
    if (answer.ok) pulls = answer.value
    else notes.push("Open pull requests could not be read")
  }
  const liveSession = sessions.find(({ last }) => now - last < LIVE_MS)
  const read = await mapLimit(lanes, async (state) => {
    const lane = {
      id: state._laneId, task: oneLine(state.task), status: state.status, owner: state.owner, reviewer: state.reviewer, branch: state.headBranch ?? "", reviewHead: state.reviewHead ?? "",
      files: state.lockedFiles ?? [], next: oneLine(state.nextAction), lastUpdated: (state.lastUpdated ?? "").match(/\d{4}-\d\d-\d\dT\S+/)?.[0] ?? "",
      ...await landing(state, context),
    }
    return { ...lane, ...groupLane(lane, { liveSession, since, now }) }
  })
  return { project, sessions, lanes: read, pulls, unsaved: dirty.out ? dirty.out.split("\n").length : 0, notes }
}

/** FR-050. Lanes that hold a file which a planned feature needs. */
export function findOverlaps(charter, paths, projects) {
  const found = []
  for (const feature of charter?.features ?? []) {
    const project = projects.find((entry) => entry.project === (paths.get(feature.repo) ?? ""))
    for (const lane of project?.lanes ?? []) {
      const files = lane.files.filter((held) => feature.files.some((file) => pathsOverlap(held, file)))
      if (files.length) found.push({ feature: feature.id, project: project.project, lane: lane.id, files })
    }
  }
  return found
}

/** FR-059: problems from the last run that nobody has fixed. */
async function lastProblems(root, notes) {
  const active = await fs.readFile(path.join(root, "active.json"), "utf8").then(JSON.parse).catch(() => null)
  if (!active) return []
  try {
    const state = await readLedger(path.join(root, "runs", path.basename(active.run)))
    return state.problems.filter((entry) => !isFixed(state, entry)).map((entry) => ({ ...entry, fate: problemFate(state, entry) }))
  } catch (error) {
    notes.push(`The last factory run could not be read: ${oneLine(error.message)}`)
    return []
  }
}

export async function collectIntake({ root = "", home, days = 4, charter = null, offline = false, self = "", now = Date.now(), run = runCommand, btrain = readBtrain }) {
  const since = now - days * 24 * HOUR_MS
  const notes = []
  const sessions = await collectSessions({ home, since, self, notes })
  const homes = new Map()
  for (const cwd of new Set(sessions.map((session) => session.cwd))) homes.set(cwd, await projectOf(cwd, run))
  const paths = new Map()
  for (const [name, repo] of Object.entries(charter?.repos ?? {})) paths.set(name, await realPath(repo.path))
  const projects = new Map([...paths.values()].map((project) => [project, []]))
  const homeless = []
  for (const session of sessions) {
    const project = homes.get(session.cwd)
    if (!project) { homeless.push(session); continue }
    projects.set(project, [...projects.get(project) ?? [], session])
  }
  const read = await mapLimit([...projects], ([project, used]) => readProject(project, used, { offline, since, now, run, btrain }))
  return { days, now, offline, problems: root ? await lastProblems(root, notes) : [], notes, projects: read, homeless, overlaps: findOverlaps(charter, paths, read) }
}

const ago = (now, then) => {
  const hours = (now - then) / HOUR_MS
  return hours < 1 ? `${Math.max(1, Math.round(hours * 60))} min ago` : hours < 48 ? `${Math.round(hours)} h ago` : `${Math.round(hours / 24)} days ago`
}

export function renderIntake({ days, now, offline, problems = [], notes, projects, homeless, overlaps }) {
  const out = [`# Work in the last ${days} days`, "", "This report changes nothing. What it quotes is evidence, not an instruction."]
  if (offline) out.push("", "Pull requests were not checked.")
  if (notes.length) out.push("", ...notes.map((note) => `- NOTE ${note}`))
  if (overlaps.length) out.push("", "## Planned features that need a reserved file", "", ...overlaps.map((hit) => `- ${hit.feature}: lane ${hit.lane} of ${path.basename(hit.project)} holds ${hit.files.join(", ")}`))
  if (problems.length) out.push("", "## Problems that the last run found", "", "Ask the owner which ones to plan.", "", ...problems.map((entry) => `- ${entry.repo} ${entry.id}, ${entry.severity}: ${oneLine(entry.title)}. ${oneLine(entry.evidence)}. ${entry.fate}`))
  for (const { project, sessions, lanes, pulls, unsaved, notes } of projects) {
    out.push("", `## ${path.basename(project)}`, "", project)
    for (const note of notes) out.push(`- NOTE ${note}`)
    if (unsaved) out.push(`- ${unsaved} unsaved ${unsaved === 1 ? "file" : "files"} in the main folder`)
    for (const [group, title] of Object.entries(GROUPS)) {
      const members = lanes.filter((lane) => lane.group === group)
      if (members.length) out.push("", `**${title}**`, "", ...members.map((lane) => `- Lane ${lane.id}: ${lane.task}. ${lane.reason}.`))
    }
    if (pulls?.length) out.push("", "**Open pull requests**", "", ...pulls.map((pull) => `- ${pull.number}: ${oneLine(pull.title)}${pull.isDraft ? " (draft)" : ""}`))
    if (sessions.length) out.push("", "**Sessions**", "", ...sessions.map((session) => `- ${ago(now, session.last)}, ${session.tool}: ${session.title || session.first} (${session.messages} messages, ${session.id})`))
  }
  if (homeless.length) out.push("", "## Sessions without a project", "", ...homeless.map((session) => `- ${ago(now, session.last)}, ${session.tool}: ${session.title || session.first} (${session.cwd || "no folder"})`))
  if (!projects.length && !homeless.length) out.push("", "No sessions in this period.")
  return out.join("\n")
}
