// One Slack message for all projects: what is blocked, what runs, what waits.
//
// It is edited in place, so it makes no noise. An edit notifies nobody, so a
// new blocker also gets one reply in the thread that mentions the owner. No
// model is used, and nothing in a project changes. Titles and texts of
// sessions stay on this computer: only their number is shown.

import { createHash } from "node:crypto"
import { existsSync } from "node:fs"
import fs from "node:fs/promises"
import path from "node:path"
import { readProjectConfig, withFileLock } from "../core.mjs"
import { addPin, postMessage, updateMessage } from "../slack/client.mjs"
import { btrainHome, loadSlackCredentials } from "../slack/credentials.mjs"
import { operatorId } from "../slack/config.mjs"
import { readJsonOr, writeJsonAtomic } from "../slack/outbox.mjs"
import { capMessage, prepareAgentText } from "../slack/text.mjs"
import { providerOf } from "./classify.mjs"
import { collectSessions, mapLimit, projectOf, PULL_FIELDS, readBtrain, readProject, runCommand } from "./intake.mjs"
import { installEntry, launchEnv, logFor, pinRuntime, removeEntry } from "./launchd.mjs"
import { providerOfAgent, readProviders } from "./providers.mjs"
import { readStatus } from "./report.mjs"
import { activeRun } from "./tick.mjs"

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const LIVE_MS = 30 * MINUTE
// Work that nobody touched for this long is not news.
const PULL_DAYS = 7
const LANE_DAYS = 14
const OLD_CHECK_MS = 2 * HOUR
// A blocker that is gone for less than this is the same blocker when it returns.
const FORGET_MS = HOUR
// Two updates with more time between them are not "in a row".
const IN_A_ROW_MS = 15 * MINUTE
const MAX_LINES = 8
export const REFRESH_SECONDS = 300
export const DASHBOARD_LABEL = "btrain.dashboard"
const REASONS = { quota: "usage limit reached", auth: "signed out", connection: "connection lost", missing: "not installed", model: "its model is not available", billing: "it would use paid usage" }
const LANE_WAITS = { "needs-review": "review", "ready-for-pr": "pull request", "pr-review": "pull request open", "ready-to-merge": "merge" }

const dashboardFolder = (env) => path.join(btrainHome(env), "slack-dashboard")
const say = (value, maxChars = 140) => prepareAgentText(value, { maxChars, singleLine: true })
const name = (project) => say(path.basename(project), 60)
const count = (number, noun) => `${number} ${noun}${number === 1 ? "" : "s"}`
/** Tells two texts apart. */
const mark = (value) => createHash("sha256").update(String(value ?? "")).digest("hex").slice(0, 8)
const title = (word) => word[0].toUpperCase() + word.slice(1)

/** Projects that btrain knows, plus the ones with a Slack channel or named by the owner. */
export async function listProjects({ env, settings, also = [] }) {
  const registry = await readJsonOr(path.join(btrainHome(env), "repos.json"), { repos: [] })
  const known = registry.repos.filter(({ enabled }) => enabled !== false).map((repo) => repo.path)
  const found = new Set()
  for (const folder of [...known, ...Object.keys(settings?.channels ?? {}), ...also]) {
    if (existsSync(path.join(folder, ".btrain", "project.toml"))) found.add(await fs.realpath(folder))
  }
  return [...found]
}

/** The state of the newest result for each check of a pull request. */
export function readChecks(rollup) {
  const latest = new Map()
  for (const check of rollup ?? []) {
    // Two workflows can have a check with the same name.
    const key = JSON.stringify([check.workflowName ?? "", check.name ?? check.context])
    const open = check.status ? check.status !== "COMPLETED" : ["PENDING", "EXPECTED"].includes(check.state)
    // A check that waits to run again has no start time yet, or a zero one.
    const at = open ? "9" : check.startedAt ?? ""
    if (!latest.has(key) || latest.get(key).at <= at) latest.set(key, { name: check.name ?? check.context, at, result: check.conclusion || check.state || "", open })
  }
  const names = (test) => [...latest].filter(([, check]) => test(check)).map(([, check]) => check.name)
  return { failed: names(({ open, result }) => !open && ["FAILURE", "ERROR", "CANCELLED", "TIMED_OUT", "STARTUP_FAILURE", "ACTION_REQUIRED"].includes(result)), pending: names(({ open }) => open) }
}

/** Who must act next on a lane, and for what. */
async function nextStep(lane, project, run) {
  // Checks, bots and the owner can still move an open pull request.
  if (["pr-review", "ready-to-merge"].includes(lane.status)) return { agent: "", step: LANE_WAITS[lane.status] }
  if (lane.status !== "needs-review") return { agent: lane.owner, step: LANE_WAITS[lane.status] ?? lane.status }
  // btrain refuses a verdict when the branch has moved after the request.
  const tip = lane.branch && lane.reviewHead ? await run("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${lane.branch}`], project) : { ok: false }
  return tip.ok && tip.out !== lane.reviewHead ? { agent: lane.owner, step: "new review request" } : { agent: lane.reviewer, step: "review" }
}

export async function collectDashboard({ home, root, projects, now = Date.now(), run = runCommand, btrain = readBtrain, config = readProjectConfig }) {
  // What could not be read. Its blockers are unknown, not gone.
  const unread = []
  const [record, runDir, sessions] = await Promise.all([
    readProviders(root).catch(() => { unread.push({ source: "providers", label: "the model providers" }); return { providers: {} } }),
    activeRun(root).catch(() => { unread.push({ source: "factory", label: "the factory run" }); return "" }),
    collectSessions({ home, since: now - LIVE_MS, notes: [] }),
  ])
  const factory = runDir ? await readStatus(root, runDir, { now }).catch(() => { unread.push({ source: "factory", label: "the factory run" }); return null }) : null
  const live = new Map()
  for (const { cwd } of sessions) {
    const project = await projectOf(cwd, run)
    if (project) live.set(project, (live.get(project) ?? 0) + 1)
  }
  const read = await mapLimit(projects, async (project) => {
    const settings = await config(project).catch(() => null)
    const facts = await readProject(project, [], { offline: false, since: now, now, run, btrain, unsaved: false, fields: `${PULL_FIELDS},statusCheckRollup` })
    if (facts.notes.length) unread.push({ source: project, label: name(project) })
    const isOld = ({ lastUpdated }) => now - Date.parse(lastUpdated) > LANE_DAYS * 24 * HOUR
    const lanes = await Promise.all(facts.lanes.filter((lane) => !isOld(lane)).map(async (lane) => {
      const { agent, step } = await nextStep(lane, project, run)
      return { id: lane.id, landed: lane.group === "landed", step, provider: providerOfAgent(settings, agent) || providerOf(String(agent ?? "").split("-")[0]) }
    }))
    const pulls = (facts.pulls ?? []).filter((pull) => !pull.isDraft && now - Date.parse(pull.updatedAt) < PULL_DAYS * 24 * HOUR)
      .map((pull) => ({ number: pull.number, ...readChecks(pull.statusCheckRollup) }))
    return { project, sessions: live.get(project) ?? 0, lanes, old: facts.lanes.filter(isOld).length, pulls }
  })
  return { now, projects: read, providers: record.providers, factory, unread }
}

const clock = (at, timeZone) => new Date(at).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZone }).replace(/\s/g, " ")

/** Blocked means that it cannot move without the owner or a change outside. */
export function findBlockers({ now, projects, providers, factory }, { timeZone } = {}) {
  const found = []
  if (factory?.silent) found.push({ source: "factory", key: "factory:silent", text: "*Factory run*: it stopped responding. Reply `recover` in its thread." })
  else if (factory?.status === "running" && factory.blocked) found.push({ source: "factory", // Numbers in the reason, such as free space, change with each update.
    key: `factory:blocked:${mark(factory.blocked.replace(/\d+/g, "#"))}`, text: `*Factory run*: nothing new starts. ${say(factory.blocked)}` })
  else if (factory?.status === "paused") found.push({ source: "factory", key: "factory:paused", text: `*Factory run*: paused. ${say(factory.reason)}` })
  for (const feature of factory?.status === "ended" ? [] : factory?.features ?? []) {
    if (feature.state === "parked") found.push({ source: "factory", key: `question:${factory.run}:${feature.id}:${mark(feature.parked?.question)}`, text: `*Question* on ${say(feature.repo)} ${say(feature.id)}: ${say(feature.parked?.question, 240)}` })
  }
  for (const [provider, entry] of Object.entries(providers)) {
    if (entry.status !== "out") continue
    const held = projects.map(({ project, lanes }) => [name(project), lanes.filter((lane) => !lane.landed && lane.provider === provider).map(({ id }) => say(id))]).filter(([, ids]) => ids.length)
    const back = entry.resetAt ? `, ${entry.resetAt > now ? "back by" : "was due back"} ${clock(entry.resetAt, timeZone)}` : ""
    const checked = now - entry.observedAt > OLD_CHECK_MS ? ` (last checked ${clock(entry.observedAt, timeZone)})` : ""
    const waits = held.length ? ` Waiting for it: ${held.map(([project, ids]) => `${project} ${ids.length === 1 ? "lane" : "lanes"} ${ids.join(", ")}`).join("; ")}.` : ""
    found.push({ source: "providers", key: `provider:${provider}`, text: `*${title(say(provider))} is out*: ${REASONS[entry.reason] ?? "it does not work"}${back}${checked}.${waits}` })
  }
  for (const { project, pulls } of projects) {
    for (const { number, failed } of pulls) {
      if (failed.length) found.push({ source: project, key: `checks:${project}:${number}`, text: `*${name(project)}* pull request ${number}: ${count(failed.length, "check")} failed (${failed.slice(0, 3).map((check) => say(check, 40)).join(", ")}${failed.length > 3 ? ", …" : ""})` })
    }
  }
  return found
}

export function renderDashboard(facts, { timeZone } = {}) {
  const { now, projects, providers, factory, unread } = facts
  const isOut = (provider) => providers[provider]?.status === "out"
  const running = []
  const waiting = []
  const jobs = factory?.running ?? []
  if (factory && factory.status !== "ended" && !factory.silent) {
    const work = jobs.map((job) => { const feature = factory.features.find(({ id }) => id === job.feature); return `${feature ? `${say(feature.repo)} ` : ""}${say(job.feature ?? job.job)} (${say(job.kind)})` })
    running.push(`*Factory run*${factory.expires ? `, ends ${clock(factory.expires, timeZone)}` : ""}: ${work.join(", ") || "between steps"}`)
    const busy = new Set(jobs.map(({ feature }) => feature))
    const line = factory.features.filter(({ id, state }) => !busy.has(id) && !["ready", "parked", "accepted", "changed", "rejected"].includes(state)).length
    if (line) waiting.push(`*Factory run*: ${count(line, "feature")} in line`)
  }
  const ready = (factory?.features ?? []).filter(({ state }) => state === "ready").length
  if (ready) waiting.push(`*Factory run*: ${count(ready, "finished feature")} for you to look at`)
  const open = factory?.status === "ended" ? factory.features.filter(({ state }) => state === "parked").length : 0
  if (open) waiting.push(`*Factory run*: ended with ${count(open, "open question")}`)
  const quiet = []
  const old = []
  for (const { project, sessions, lanes, old: untouched, pulls } of projects) {
    if (untouched) old.push(`${name(project)} ${untouched}`)
    const active = pulls.filter(({ failed, pending }) => pending.length && !failed.length).map(({ number }) => `checks on pull request ${number}`)
    if (sessions) active.unshift(count(sessions, "active session"))
    if (active.length) running.push(`*${name(project)}*: ${active.join(", ")}`)
    const steps = new Map()
    for (const lane of lanes) {
      if (!lane.landed && isOut(lane.provider)) continue
      const step = lane.landed ? "finished, can be closed" : lane.step
      steps.set(step, [...steps.get(step) ?? [], say(lane.id)])
    }
    if (steps.size) waiting.push(`*${name(project)}*: ${[...steps].map(([step, ids]) => `${ids.join(", ")} (${say(step)})`).join("; ")}`)
    if (!active.length && !lanes.length && !untouched && !pulls.some(({ failed }) => failed.length)) quiet.push(name(project))
  }
  const section = (icon, heading, lines, none) => [
    `${icon} *${heading}*${lines.length ? "" : ` ${none}`}`, ...lines.slice(0, MAX_LINES).map((line) => `• ${line}`),
    ...lines.length > MAX_LINES ? [`• and ${lines.length - MAX_LINES} more`] : [],
  ].join("\n")
  const blockers = findBlockers(facts, { timeZone }).map(({ text }) => text)
  return capMessage([
    `*btrain dashboard* · updated ${clock(now, timeZone)}`,
    section(blockers.length ? ":red_circle:" : unread.length ? ":warning:" : ":white_check_mark:", blockers.length ? `Blocked (${blockers.length})` : "Blocked:", blockers, unread.length ? "nothing found, but the check is not complete" : "nothing")
      + (unread.length ? `\n:warning: Could not read all of: ${[...new Set(unread.map(({ label }) => label))].join(", ")}` : ""),
    section(":large_green_circle:", running.length ? "Running" : "Running:", running, "nothing"),
    waiting.length ? section(":white_circle:", "Waiting", waiting, "") : "",
    [old.length ? `_Lanes with no change in ${LANE_DAYS} days: ${old.join(", ")}_` : "", quiet.length ? `_Quiet: ${quiet.join(", ")}_` : ""].filter(Boolean).join("\n"),
  ].filter(Boolean).join("\n\n"))
}

/**
 * Which blockers to announce. A blocker must be there twice in a row, because a
 * failed check is often run again at once. It is new again only after btrain
 * saw that it was gone. A sleeping computer or an unread source proves nothing.
 */
export function nextAlerts(seen, blockers, now, unread = []) {
  const next = {}
  const alerts = []
  const present = new Set(blockers.map(({ key }) => key))
  for (const [key, entry] of Object.entries(seen)) {
    if (present.has(key)) continue
    const gone = unread.some(({ source }) => source === entry.source) ? entry.gone : entry.gone ?? now
    if (gone === null || now - gone < FORGET_MS) next[key] = { ...entry, times: 0, gone }
  }
  for (const { source, key, text } of blockers) {
    const last = seen[key]
    const times = last && now - last.last <= IN_A_ROW_MS ? last.times + 1 : 1
    const told = last?.told ?? false
    if (times > 1 && !told) alerts.push({ key, text })
    next[key] = { source, last: now, times, told, gone: null }
  }
  return { seen: next, alerts }
}

/** Post the message once, then edit it. Announce new blockers in its thread. */
export async function publishDashboard(facts, { file, channel, token, operator, timeZone, fetchImpl }) {
  const text = renderDashboard(facts, { timeZone })
  const blockers = findBlockers(facts, { timeZone })
  const slack = { token, channel, ...fetchImpl ? { fetchImpl } : {} }
  const must = (result) => { if (!result.ok) throw new Error(`Slack refused the dashboard: ${result.error}.`); return result }
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
  return withFileLock(`${file}.lock`, async () => {
    let state = await readJsonOr(file, null)
    if (!state?.ts || !state.seen) state = null
    const save = () => writeJsonAtomic(file, state)
    if (state) {
      const result = await updateMessage({ ...slack, ts: state.ts, text })
      if (["message_not_found", "cant_update_message", "edit_window_closed"].includes(result.error)) state = null
      else must(result)
    }
    if (!state) {
      const { ts } = must(await postMessage({ ...slack, text })).body
      // The new message shows these blockers, so they need no reply.
      state = { ts, pinned: false, seen: Object.fromEntries(blockers.map(({ source, key }) => [key, { source, last: facts.now, times: 1, told: true, gone: null }])) }
      await save()
    }
    if (!state.pinned) {
      const pin = await addPin({ ...slack, timestamp: state.ts })
      state.pinned = pin.ok || pin.error === "already_pinned"
      state.pinError = state.pinned ? "" : pin.error
    }
    const { seen, alerts } = nextAlerts(state.seen, blockers, facts.now, facts.unread)
    state.seen = seen
    await save()
    for (const { key, text: blocker } of alerts) {
      must(await postMessage({ ...slack, threadTs: state.ts, text: capMessage(`${operator ? `<@${operator}> ` : ""}Now blocked: ${blocker}`) }))
      seen[key].told = true
      await save()
    }
    return { ts: state.ts, pinned: state.pinned, pinError: state.pinError, alerts: alerts.length }
  })
}

export async function runDashboard(root, options, { env, publish = publishDashboard, install = installEntry, pin = pinRuntime }) {
  if (options.remove) { await removeEntry(DASHBOARD_LABEL); return "The dashboard is no longer refreshed. Its message stays in Slack." }
  const also = typeof options.also === "string" ? options.also.split(",").map((item) => item.trim()).filter(Boolean).map((item) => path.resolve(item)) : []
  for (const project of also) if (!existsSync(path.join(project, ".btrain", "project.toml"))) throw new Error(`${project} does not use btrain. Separate folders with a comma.`)
  const credentials = await loadSlackCredentials({ env })
  const { channel } = options
  const operator = operatorId(credentials.settings)
  if (options.post || options.install) {
    if (!/^[CG][A-Z0-9]+$/.test(channel ?? "")) throw new Error("Use --channel <Slack channel ID>.")
    if (!credentials.token) throw new Error("btrain has no Slack token that it can use. Run: btrain slack setup")
    if (options.install && credentials.source !== "file") throw new Error("The job can use only a Slack token that is saved in the btrain folder. Run: btrain slack setup")
    if (!operator) throw new Error("btrain does not know whom to mention. Run: btrain slack setup")
  }
  const facts = await collectDashboard({ home: env.HOME, root, projects: await listProjects({ env, settings: credentials.settings, also }) })
  if (!options.post && !options.install) return renderDashboard(facts)
  const folder = dashboardFolder(env)
  const { alerts, pinned, pinError } = await publish(facts, { file: path.join(folder, `${channel}.json`), channel, token: credentials.token, operator })
  const done = `Updated the dashboard${alerts ? ` and announced ${count(alerts, "new blocker")}` : ""}.${pinned ? "" : ` Slack did not pin it: ${pinError}.`}`
  if (!options.install) return done
  // The first update worked, so the job can do the same.
  const cli = await pin(folder)
  await install({
    label: DASHBOARD_LABEL, env: { ...launchEnv(root, env), ...env.BRAIN_TRAIN_HOME ? { BRAIN_TRAIN_HOME: env.BRAIN_TRAIN_HOME } : {} }, log: logFor(DASHBOARD_LABEL), interval: REFRESH_SECONDS,
    args: [process.execPath, cli, "factory", "dashboard", "--post", "--channel", channel, ...also.length ? ["--also", also.join(",")] : []],
  })
  return `${done} It is refreshed every ${REFRESH_SECONDS / 60} minutes. To stop it: btrain factory dashboard --remove`
}
