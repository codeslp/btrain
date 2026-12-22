// Offline comparison of the local workflow with and without the scout.
// Candidate results never reach the caller of shadow(), so no prompt or
// verdict can depend on them.
import { execFileSync, spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { devNull, tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { scopePath } from "../../context_scout/policy.mjs"

const paths = briefing => new Set((briefing?.sources ?? []).map(source => source.path))
const size = briefing => Buffer.byteLength(JSON.stringify(briefing ?? null))

// Counts only. Paths, prompts and source text stay with the evaluator.
function observe(id, baseline, candidate, ms) {
  const before = paths(baseline), after = paths(candidate)
  const shared = [...before].filter(path => after.has(path)).length
  return { id, shared, baselineOnly: before.size - shared, candidateOnly: after.size - shared,
    baselineBytes: size(baseline), candidateBytes: size(candidate), partial: candidate?.partial === true, ms: Math.round(ms) }
}

// Return the baseline exactly as produced. A slow, failed or refused candidate
// is recorded as an error and cannot delay or change the briefing's content.
export async function shadow({ id, baseline, candidate, record, timeoutMs = 15000 }) {
  const briefing = await baseline()
  const frozen = structuredClone(briefing)
  const controller = new AbortController()
  const started = performance.now()
  let timer, row
  try {
    const late = new Promise((_, reject) => {
      timer = setTimeout(() => { controller.abort(); reject(new Error("Candidate timed out")) }, timeoutMs)
    })
    row = observe(id, frozen, await Promise.race([candidate({ signal: controller.signal }), late]), performance.now() - started)
  } catch {
    row = { id, error: true }
  } finally { clearTimeout(timer) }
  try { await record(row) } catch { /* A lost observation must not affect the task. */ }
  return frozen
}

export function summarize(rows) {
  const done = rows.filter(row => !row.error)
  const sum = key => done.reduce((total, row) => total + row[key], 0)
  return { tasks: rows.length, failed: rows.length - done.length, partial: done.filter(row => row.partial).length,
    shared: sum("shared"), baselineOnly: sum("baselineOnly"), candidateOnly: sum("candidateOnly"),
    baselineBytes: sum("baselineBytes"), candidateBytes: sum("candidateBytes") }
}

function snapshot(base, { base: revision, files, observations }, source) {
  const repo = join(base, "repo")
  const env = { PATH: process.env.PATH, HOME: base, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0",
    GIT_AUTHOR_NAME: "Pilot", GIT_AUTHOR_EMAIL: "pilot@example.invalid", GIT_COMMITTER_NAME: "Pilot", GIT_COMMITTER_EMAIL: "pilot@example.invalid" }
  const git = (...args) => execFileSync("git", ["-c", `core.hooksPath=${devNull}`, "-c", "maintenance.auto=false", ...args],
    { cwd: repo, env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] })
  function write(path, text) {
    const target = join(repo, scopePath(path))
    if (text === null) return rmSync(target)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, text)
  }
  mkdirSync(repo)
  git("init", "-q")
  if (revision) {
    git("fetch", "-q", "--no-tags", ...(observations.history === "depth=1" ? ["--depth=1"] : []), "file://" + source, revision)
    git("checkout", "-q", "--detach", revision)
  } else {
    for (const [path, text] of Object.entries(files)) write(path, text)
    git("add", "-f", ".")
    git("commit", "-qm", "snapshot")
  }
  return { repo, env, git, write }
}

function native(plan, { repo, env, git }) {
  const [command, ...args] = plan.command
  const out = command ? spawnSync(command, args, { cwd: repo, env, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 }) : { status: 1, stdout: "" }
  if (![0, 1].includes(out.status)) return { id: plan.id, error: true }
  const sources = new Map()
  for (const line of out.stdout.split("\n")) {
    const [, path, number] = line.match(/^(?:\.\/)?(.+?):(\d+):/) ?? []
    if (path && !sources.has(path)) sources.set(path, { path, line: Number(number) })
    if (sources.size === plan.limit) break
  }
  const commits = plan.history.length ? git(...plan.history).split("\n").map(row => row.split("\t"))
    .filter(([sha, subject]) => sha && plan.terms.some(word => subject.toLowerCase().includes(word))).slice(0, plan.limit).map(([sha]) => ({ sha })) : []
  return { id: plan.id, sources: [...sources.values()], commits, investigation: { action: "search", covered: [], bytes: 0, externalCalls: 0 } }
}

// Save, apply the case's later edits, then reopen. Cases without edits use one search.
function scouted(entry, cli, { repo, env, write }) {
  const { edits, criterion = [] } = entry.observations
  const started = performance.now()
  const run = args => {
    const out = spawnSync(process.execPath, [cli, ...args, "--json"], { cwd: repo, env, encoding: "utf8", timeout: 20000, maxBuffer: 64 * 1024 * 1024 })
    if (out.status !== 0) throw new Error("Scout failed")
    return JSON.parse(out.stdout)
  }
  const flags = [...entry.scopes.flatMap(scope => ["--scope", scope]), ...criterion.flatMap(name => ["--criterion", name]),
    ...(entry.group === "history" ? ["--history"] : [])]
  let report = run(["scout", "--task", entry.task, ...(edits ? ["--save"] : []), ...flags])
  let bytes = report.counts.bytes, reread = 0
  if (edits) {
    for (const [path, text] of Object.entries(edits)) write(path, text)
    report = run(["show", report.id])
    reread = report.counts.scanned
  }
  return { id: entry.id, sources: report.sources, commits: (report.commits ?? []).map(({ sha }) => ({ sha })),
    investigation: { action: report.action ?? "search", covered: covered(report), stale: report.stale?.length ?? 0, reread,
      gaps: report.gaps?.length ?? 0, bytes, externalCalls: report.counts.externalCalls ?? 0, ms: Math.round(performance.now() - started) } }
}

// A fresh search names a criterion by key, a saved one by question and key.
const covered = report => (report.criteria ?? []).filter(item => item.leads?.length)
  .map(item => String(item.id ?? item.key).replace(/^q\d+\./, ""))

// Run each local case once per arm in its own disposable checkout.
export function runLocal(cases, plans, { cli, source }) {
  const terms = plan => (plan.command[plan.command.indexOf("-e") + 1] ?? "").replace(/^\\b\(\?:|\)\\b$/g, "").split("|").filter(Boolean)
  const rows = { baseline: [], candidate: [] }
  for (const entry of cases.filter(item => item.group !== "provider")) {
    const base = mkdtempSync(join(tmpdir(), "scout-pilot-"))
    try {
      const checkout = snapshot(base, entry, source)
      const plan = plans.find(item => item.id === entry.id)
      try { rows.baseline.push(native({ ...plan, terms: terms(plan) }, checkout)) }
      catch { rows.baseline.push({ id: entry.id, error: true }) }
      try { rows.candidate.push(scouted(entry, cli, checkout)) }
      catch { rows.candidate.push({ id: entry.id, error: true }) }
    } finally { rmSync(base, { recursive: true, force: true }) }
  }
  return rows
}
