// Spec 029 FR-031, FR-036: what the owner reads. One page for the run, and a
// ready pull request text for each finished feature.

import fs from "node:fs/promises"
import path from "node:path"
import { readProjectConfig } from "../core.mjs"
import { writeJsonAtomic } from "../slack/outbox.mjs"
import { readConfirmedCharter } from "./charter.mjs"
import { clonePaths, featureBranch, git } from "./clone.mjs"
import { readCombined } from "./combined.mjs"
import { readJobFile } from "./job.mjs"
import { readLedger } from "./ledger.mjs"
import { problemFate, specOf } from "./problems.mjs"
import { availabilityNotice, readProviders } from "./providers.mjs"
import { findBlockers, notRunBy } from "./refusals.mjs"

const MINUTE = 60_000
/** A tick runs every five minutes. After this long without one, the factory has stopped. */
export const SILENT_MS = 20 * MINUTE

const flat = (text) => String(text ?? "").replace(/\s+/g, " ").trim()
/** One line. A builder can write HTML that looks like part of the page. */
const one = (text) => flat(text).replaceAll("<", "&lt;")
const code = (text) => flat(text).replaceAll("`", "'")
const time = (value) => (value ? `${new Date(value).toISOString().slice(0, 16).replace("T", " ")} UTC` : "never")
const count = (number, word) => `${number} ${word}${number === 1 ? "" : "s"}`
const bullets = (items, none) => (items.length ? items.map((item) => `- ${item}`).join("\n") : none)

const withoutChecks = (needs) => (needs.length ? `. The reviewer was not able to run ${needs.map((need) => `\`${code(need)}\``).join(", ")}` : "")

export const pullRequestPath = (runDir, feature) => path.join(runDir, "features", feature, "pull-request.md")

/** Save the title, description, checks and reviews of a finished feature. */
export async function writePullRequest(runDir, { state, charter, feature: id }) {
  const feature = state.features[id]
  const spec = specOf(charter, state, id)
  const { features } = clonePaths(runDir, feature.repo)
  const jobs = Object.values(state.jobs).filter((job) => job.feature === id && job.endedAt)
  const results = new Map(await Promise.all(jobs.map(async (job) => [job.job, await readJobFile(runDir, job.job, "result.json")])))
  const slices = [], gaps = []
  for (let slice = 1; slice <= feature.slice; slice += 1) {
    const built = jobs.filter((job) => job.slice === slice && ["build", "fix"].includes(job.kind) && job.outcome === "completed")
    const report = results.get(built.at(-1)?.job)?.summary ?? {}
    slices.push(`${one(spec.slices[slice - 1])}. ${one(report.summary)}`)
    if (one(report.gaps)) gaps.push(one(report.gaps))
  }
  const check = jobs.findLast((job) => job.kind === "check" && job.head === feature.head)
  const checks = (results.get(check?.job)?.checks ?? []).map(({ command, exitCode }) => `\`${command.join(" ")}\`: ${exitCode === 0 ? "passed" : `exit ${exitCode}`}`)
  const later = ({ head, decision }) => {
    const debt = state.debt.find((entry) => entry.feature === id && entry.head === head)
    if (decision !== "approved" || !debt) return ""
    if (!debt.paidBy) return ", not yet checked by another lab"
    return debt.decision === "approved" ? `. ${debt.paidBy} approved it later` : `. ${debt.paidBy} later asked for changes`
  }
  const reviews = jobs.filter((job) => job.kind === "review").map((job) => results.get(job.job)?.event).filter((event) => event?.type === "verdict-recorded")
    .map((event) => `${event.decision === "approved" ? "Approved" : "Changes requested"} by ${event.reviewer} at ${event.head.slice(0, 10)}${event.tier === "same-lab" ? `. Same lab as the builder${later(event)}` : ""}${withoutChecks(notRunBy(state, { feature: id, head: event.head }))}`)
  const left = spec.slices.slice(feature.slice)
  const text = `# ${one(spec.goal)}

## What changed
${bullets(slices, "Nothing.")}

## Accepted when
${bullets(spec.acceptance.map(one))}

## Checks on the final commit
${bullets(checks, "None recorded.")}

## Reviews
${bullets(reviews, "None recorded.")}

${feature.hidden?.head === feature.head ? `## Hidden scenarios\n- ${feature.hidden.passed ? "All passed" : "Some failed"}\n\n` : ""}## Still open
${bullets([...gaps, ...left.map((slice) => `Not built yet: ${one(slice)}`)], "Nothing reported.")}

## Files
\`\`\`text
${await git(path.join(features, id), ["diff", "--stat", `${jobs[0].head}..${feature.head}`])}
\`\`\`

Built by btrain factory mode. Branch \`${featureBranch(runDir, id)}\`, commit \`${feature.head}\`.
`
  const file = pullRequestPath(runDir, id)
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
  await fs.writeFile(`${file}.new`, text, { mode: 0o600 })
  await fs.rename(`${file}.new`, file)
}

export async function readTicks(runDir) {
  const text = await fs.readFile(path.join(runDir, "ticks.jsonl"), "utf8").catch(() => "")
  return text.split("\n").filter(Boolean).flatMap((line) => { try { return [JSON.parse(line)] } catch { return [] } })
}

/** Serious ones first. What happens next is the factory's own text. */
export function problemLines(problems) {
  return [...problems].sort((left, right) => (left.severity === right.severity ? 0 : left.severity === "serious" ? -1 : 1)).map((entry) =>
    `**${entry.id}, ${entry.severity}** in ${entry.repo}: ${one(entry.title)}. Evidence: ${one(entry.evidence)}${entry.suggestion ? ` Suggested fix: ${one(entry.suggestion)}` : ""}${entry.files.length ? ` Files: ${entry.files.map(one).join(", ")}.` : ""} ${entry.fate}`)
}

/** Refusals from before each job kept its own record, and refused changes. */
function otherRefusals(state) {
  const known = new Set(state.refusals.flatMap(({ commands }) => commands.map(({ tool, action }) => flat(`${tool}: ${action}`).slice(0, 150))))
  return state.refused.filter(({ action }) => !known.has(flat(action).slice(0, 150)) && !(state.refusals.length && /^and \d+ more$/.test(action)))
}

const EFFECT = { stopped: "The work stopped there", weakened: "The work went on without it" }
function blockerLines({ groups, minor, unclear = 0, unread }) {
  return [
    ...groups.map(({ repo, role, need, effect, jobs, of, example }) => `**${repo} ${role}** was not able to run \`${code(need)}\` in ${jobs} of ${count(of, "job")}. ${EFFECT[effect]}. For example: \`${code(example).slice(0, 160)}\``),
    ...(unclear ? [`${count(unclear, "more refused command")} in jobs that did not finish. They may be the reason. The output in each job's folder has them`] : []),
    ...(minor ? [`${count(minor, "other refused command")} that the work did not need. The output in each job's folder has them`] : []),
    ...unread.map(({ reason, jobs }) => `Refusals are unknown for ${count(jobs, "job")}, because ${one(reason)}`),
  ]
}

/** Everything the page shows, as plain data. */
export async function readStatus(root, runDir, { now }) {
  const state = await readLedger(runDir)
  const ticks = await readTicks(runDir)
  const last = ticks.at(-1)
  const { charter } = await readConfirmedCharter(runDir, { digest: state.digest, startedAt: Date.parse(state.startedAt), now }).catch(() => ({ charter: null }))
  const goals = charter ? Object.fromEntries(Object.keys(state.features).map((id) => [id, specOf(charter, state, id).goal])) : {}
  const gaps = ticks.slice(1).map((tick, index) => ({ from: ticks[index].at, to: tick.at })).filter(({ from, to }) => Date.parse(to) - Date.parse(from) > SILENT_MS)
  // SC-002: a pass must find work running, or say why there is none.
  const explained = ticks.filter((tick) => tick.running.length || tick.blocked || Object.keys(tick.waits).length || tick.done || tick.status !== "running").length
  const notices = []
  const combined = []
  for (const repo of new Set(Object.values(state.features).map((feature) => feature.repo))) {
    const config = await readProjectConfig(clonePaths(runDir, repo).main).catch(() => undefined)
    const together = await readCombined(runDir, repo)
    if (together) combined.push({ repo, ...together })
    notices.push(...availabilityNotice(await readProviders(root), { now, config, all: true }).split("\n").filter(Boolean))
  }
  return {
    run: path.basename(runDir), status: state.status, reason: state.reason, expires: charter?.expires ?? null, lastActivity: last?.at ?? null,
    silent: state.status !== "ended" && (!last || now - Date.parse(last.at) > SILENT_MS), blocked: last?.blocked ?? "", errors: last?.errors ?? [], waits: last?.waits ?? {},
    running: Object.values(state.jobs).filter((job) => !job.endedAt), gaps, ticks: ticks.length, explained, notices: [...new Set(notices)], combined,
    features: Object.values(state.features).map((feature) => ({ ...feature, goal: goals[feature.id] ?? "", branch: featureBranch(runDir, feature.id), folder: path.join(clonePaths(runDir, feature.repo).features, feature.id) })),
    debt: state.debt.filter((entry) => !entry.paidBy).map((entry) => ({ ...entry, notRun: notRunBy(state, entry) })), findings: state.debt.filter((entry) => entry.paidBy && entry.decision !== "approved" && !entry.handled), refused: otherRefusals(state), blockers: findBlockers(state),
    problems: state.problems.map((entry) => ({ ...entry, fate: problemFate(state, entry) })),
  }
}

export function renderReport(status, runDir) {
  const { features } = status
  const inState = (...states) => features.filter((feature) => states.includes(feature.state))
  const health = status.silent ? `**Stopped.** Last activity ${time(status.lastActivity)}. Run \`btrain factory recover\`.`
    : status.status === "running" ? `Working. Last activity ${time(status.lastActivity)}.` : `The run is ${status.status}. ${one(status.reason)} Last activity ${time(status.lastActivity)}.`
  const tally = (decision) => features.filter((feature) => feature.decision === decision).length
  const unchecked = (feature) => (status.debt.some((entry) => entry.feature === feature.id) ? " Not yet checked by another lab." : "")
  return [
    `# Factory run ${status.run}`,
    `${health}${status.expires ? ` Ends ${time(status.expires)}.` : ""}`,
    status.blocked && status.status === "running" ? `Nothing new starts: ${status.blocked}` : "",
    status.errors.length ? `## Problems\n${bullets(status.errors.map(one))}` : "",
    status.findings.length ? `## Problems found in approved work\n${bullets(status.findings.map((entry) => `**${entry.feature}** (${inState("accepted", "changed", "rejected").some(({ id }) => id === entry.feature) ? "you decided on it already" : "the factory repairs it next, unless it waits for you"}): ${entry.paidBy} says: ${one(entry.finding)}`))}` : "",
    `## Ready for you\n${bullets(inState("ready").map((feature) =>
      `**${feature.id}**: ${one(feature.goal)} (${feature.slice} of ${count(feature.slices, "slice")}).${unchecked(feature)} Branch \`${feature.branch}\` in \`${feature.folder}\`. Text: \`${pullRequestPath(runDir, feature.id)}\``), "Nothing yet.")}`,
    `## Questions for you\n${bullets(inState("parked").map((feature) =>
      `**${feature.id}**: ${one(feature.parked.question)} Tried: ${one(feature.parked.tried)} Suggested: ${one(feature.parked.suggestedDefault)}`), "None.")}`,
    `## Approved only by the builder's own lab\n${bullets(status.debt.map((entry) => `${entry.feature} at ${entry.head.slice(0, 10)}, by ${entry.reviewer}${withoutChecks(entry.notRun ?? [])}`), "None.")}`,
    `## Model providers\n${bullets(status.notices, "All available.")}`,
    status.combined.length ? `## Finished features together\n${bullets(status.combined.map(({ repo, features: ids, conflicts, passed }) =>
      !conflicts ? `${repo}: the check of ${ids.join(", ")} did not finish` : `${repo}: ${conflicts.length ? conflicts.map(({ feature, files }) => `${feature} conflicts in ${files.join(", ")}`).join("; ") : `${ids.join(", ")} combine without conflicts`}. Checks ${passed === null ? "could not run" : passed ? "pass" : "fail"}.`))}` : "",
    status.problems.length ? `## Problems found along the way\n${bullets(problemLines(status.problems))}` : "",
    `## What blocked the agents\n${bullets([...blockerLines(status.blockers), ...new Set(status.refused.map((entry) => `${entry.feature}: \`${code(entry.action)}\` was refused`))], "Nothing.")}`,
    `## In progress\n${bullets(inState("queued", "building", "checking", "reviewing", "fixing", "finishing").map((feature) => {
      const job = status.running.find((entry) => entry.job === feature.job)
      const doing = job ? `${job.kind} running since ${time(job.plannedAt)}` : status.waits[feature.id] ?? feature.state
      return `${feature.id}, slice ${feature.slice} of ${feature.slices}: ${doing}`
    }), "Nothing.")}`,
    `## Record\n${bullets([
      `Your decisions: ${tally("accepted")} accepted, ${tally("changed")} changed, ${tally("rejected")} rejected`,
      `${count(status.ticks, "pass")}. ${status.explained} found work running or knew why not`.replace("passs", "passes"),
      ...status.gaps.map((gap) => `No activity from ${time(gap.from)} to ${time(gap.to)}`),
    ])}`,
  ].filter(Boolean).join("\n\n") + "\n"
}

export async function writeReport(root, runDir, { now }) {
  const status = await readStatus(root, runDir, { now })
  const file = path.join(root, "report.md")
  await fs.writeFile(`${file}.new`, renderReport(status, runDir), { mode: 0o600 })
  await fs.rename(`${file}.new`, file)
  await writeJsonAtomic(path.join(root, "report.json"), status)
  return status
}
