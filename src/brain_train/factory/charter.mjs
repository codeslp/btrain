// Spec 029 FR-001-FR-008 and FR-012: what one unattended run may do. The owner
// confirms a charter once. Anything it does not list is refused.
//
// The command rules here stop mistakes. They are not a sandbox: a package
// script can still do anything, so the owner must know what each one runs.

import { createHash } from "node:crypto"
import fs from "node:fs/promises"
import path from "node:path"
import { parseCharterSyntax } from "./charter-syntax.mjs"

export const MAX_RUN_DAYS = 10
const DAY_MS = 86_400_000
const ID = /^[a-z0-9][a-z0-9-]{0,47}$/
const AGENT = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/
const SLACK_CHANNEL = /^[CG][A-Z0-9]{6,20}$/
const BRANCH = /^(?!.*(?:\.\.|\/\/|@\{))[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/
const TIMESTAMP = /^(\d{4}-\d\d-\d\d)T\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/

const LIMITS = { workers: [2, 1, 4], check_runs: [1, 1, 2], slices_per_feature: [3, 1, 10], fix_rounds: [2, 1, 5], found_fixes: [0, 0, 5] }
const TOP_KEYS = ["version", "expires", "confirmed_by", "allow", "limits", "slack", "repos", "features"]
const REPO_KEYS = ["path", "base", "builder", "reviewers", "push", "draft_pr", "setup", "checks", "commands"]
const FEATURE_KEYS = ["id", "repo", "goal", "files", "exclude", "acceptance", "slices", "depends_on", "hidden"]

// FR-005. Files that hold permissions, credentials, btrain state or the
// checks themselves, at any depth in the project.
const PROTECTED_PATHS = [".git", ".btrain", ".claude/settings.json", ".claude/settings.local.json", ".github/workflows", ".husky"]
const SECRET_FILES = new Set([".env", ".envrc", ".npmrc", ".netrc", ".pypirc", ".ssh", ".aws"])

const REFUSED_PROGRAMS = new Set([
  "gh", "hub", "glab", "curl", "wget", "ssh", "scp", "sftp", "rsync", "nc", "sudo", "su", "rm", "find", "env", "cross-env", "xargs",
  "nohup", "timeout", "time", "nice", "command", "eval", "exec", "railway", "vercel", "netlify", "fly", "flyctl", "wrangler", "heroku",
  "aws", "gcloud", "az", "kubectl", "terraform", "launchctl", "security", "osascript", "crontab", "btrain", "bth", "claude", "codex",
  "cursor-agent",
])
// These start another program that is named later in the command.
const LAUNCHERS = new Set(["npx", "bunx", "pnpx", "uvx", "pipx", "dlx", "exec", "x", "uv", "poetry", "pipenv"])
const READ_ONLY_GIT = new Set(["status", "diff", "log", "show", "ls-files", "grep", "rev-parse"])
const GIT_SIDE_EFFECT = /^-O|^--(?:output|open-files-in-pager|ext-diff)/
const INTERPRETERS = [
  { name: /^(?:ba|z|da|k|fi)?sh$/, inline: /^-[a-z]*c/i, takesValue: /^(?:[-+][oO]|--rcfile|--init-file)$/ },
  { name: /^(?:node|deno|bun|tsx)$/, inline: /^-(?:e|p|pe)$|^--(?:eval|print)|^eval$/, takesValue: /^(?:-r|-C|--require|--import|--(?:experimental-)?loader|--conditions)$/ },
  { name: /^python[\d.]*$/, inline: /^-[a-zA-Z]*c/, takesValue: /^-[WX]$/ },
  { name: /^(?:npx|exec)$/, inline: /^(?:-c|--call)/, takesValue: /^(?:-p|--package)$/ },
  { name: /^php$/, inline: /^-r/, takesValue: /^-[cd]$/ },
  { name: /^(?:perl|ruby)$/, inline: /^-[a-zA-Z]*[eE]/, takesValue: /^-[Ir]$/ },
]
const RELEASE_WORD = /(?:^|[:_./-])(?:deploy|publish|release|push|merge)(?:$|[:_./-])/i
const TEST_PATH = /(?:^|\/)(?:tests?|spec|__tests__)\/|\.(?:test|spec)\./
export const isTestPath = (file) => TEST_PATH.test(file)
const BUILD_MODE = /^(?:-c|--config|--configuration|--profile)$/

export class CharterError extends Error {
  constructor(problems) {
    super(`The charter is not valid.\n${problems.map((problem) => `- ${problem}`).join("\n")}`)
    this.name = "CharterError"
    this.problems = problems
  }
}

const isTable = (value) => value !== null && typeof value === "object" && !Array.isArray(value)
const isText = (value) => typeof value === "string" && value.trim() !== ""
const isTextList = (value) => Array.isArray(value) && value.every(isText)

function runsInlineCode({ inline, takesValue }, words) {
  for (let index = 0; index < words.length; index += 1) {
    if (inline.test(words[index])) return true
    if (takesValue.test(words[index])) index += 1
    else if (!/^[-+]/.test(words[index])) return false
  }
  return false
}

/** Why this argument list may not run unattended, or "". */
export function commandProblem(words) {
  if (!isTextList(words) || words.length === 0) return "must be a list of words"
  let launched = true
  for (const [index, word] of words.entries()) {
    // `vercel@latest` and `/usr/bin/curl` name the same programs.
    const name = path.posix.basename(word).replace(/(.)@.*$/, "$1").toLowerCase()
    if (launched && REFUSED_PROGRAMS.has(name)) return `may not use "${name}"`
    launched = LAUNCHERS.has(name) || (launched && index > 0)
    if (name === "git") {
      if (!READ_ONLY_GIT.has(words[index + 1]) || words.some((entry) => GIT_SIDE_EFFECT.test(entry))) return "may use git only to read"
    }
    const interpreter = INTERPRETERS.find((entry) => entry.name.test(name))
    if (interpreter && runsInlineCode(interpreter, words.slice(index + 1))) return "may not run inline code"
    const buildMode = word.startsWith("-") || BUILD_MODE.test(words[index - 1] ?? "")
    if (!buildMode && !TEST_PATH.test(word) && RELEASE_WORD.test(word.replace(/([a-z])([A-Z])/g, "$1-$2"))) return `may not use "${word}"`
  }
  return ""
}

/** A repository path in one spelling, or null when it is unsafe. */
export function cleanPath(value) {
  if (!isText(value) || /[\\*?{}~]/.test(value) || path.posix.isAbsolute(value)) return null
  const parts = value.split("/").filter((part) => part !== "" && part !== ".")
  return parts.length === 0 || parts.includes("..") ? null : parts.join("/")
}

// The default macOS disk treats these spellings as one file. Upper case first
// joins letters such as "ß" and "ss".
const foldPath = (value) => value.normalize("NFC").toUpperCase().toLowerCase().normalize("NFC").replace(/\/+$/, "")

/** True when `file` is `folder` or is below it. */
export const pathContains = (folder, file) => `${foldPath(file)}/`.startsWith(`${foldPath(folder)}/`)

export const pathsOverlap = (left, right) => pathContains(left, right) || pathContains(right, left)

/** True for a file that holds, or a folder that contains, protected settings. */
export function isProtectedPath(value) {
  const parts = foldPath(value).split("/")
  return parts.some((part, index) => SECRET_FILES.has(part) || part.startsWith(".env.") ||
    PROTECTED_PATHS.some((entry) => pathsOverlap(entry, parts.slice(index).join("/"))))
}

function unknownKeys(table, allowed, where, problems) {
  for (const key of Object.keys(table)) if (!allowed.includes(key)) problems.push(`${where}: unknown setting "${key}"`)
}

function readExpiry(value, startedAt, problems) {
  const time = isText(value) && TIMESTAMP.exec(value) ? Date.parse(value) : NaN
  // Date.parse rolls an impossible day into the next month.
  const day = Number.isNaN(time) ? "" : TIMESTAMP.exec(value)[1]
  if (!day || new Date(`${day}T00:00:00Z`).toISOString().slice(0, 10) !== day) {
    problems.push('expires must be a date, time and zone, such as "2026-01-16T12:00:00Z"')
  } else if (time <= startedAt) problems.push("expires must be after the start of the run")
  else if (time - startedAt > MAX_RUN_DAYS * DAY_MS) problems.push(`expires must be within ${MAX_RUN_DAYS} days of the start`)
}

function readRepo(name, repo, problems) {
  const where = `repos.${name}`
  const say = (message) => problems.push(`${where} ${message}`)
  if (!ID.test(name)) say("needs a name of lowercase letters, digits and hyphens")
  if (!isTable(repo)) { say("must be a section"); return null }
  unknownKeys(repo, REPO_KEYS, where, problems)
  if (!isText(repo.path) || !path.isAbsolute(repo.path)) say("path must be an absolute path")
  if (typeof repo.base !== "string" || !BRANCH.test(repo.base)) say("base must be a branch name")
  if (typeof repo.builder !== "string" || !AGENT.test(repo.builder)) say("builder must be an agent name")
  if (!isTextList(repo.reviewers) || !repo.reviewers.length || !repo.reviewers.every((agent) => AGENT.test(agent))) {
    say("reviewers must list at least one agent name")
  } else if (repo.reviewers.some((agent) => agent.toLowerCase() === String(repo.builder).toLowerCase())) {
    say("reviewers may not include the builder")
  }
  for (const key of ["push", "draft_pr"]) if (repo[key] !== undefined && typeof repo[key] !== "boolean") say(`${key} must be true or false`)
  if (repo.draft_pr === true && repo.push !== true) say("draft_pr also needs push = true")

  for (const key of ["setup", "checks"]) {
    const list = repo[key] ?? []
    if (!Array.isArray(list) || (key === "checks" && !list.length)) { say(`${key} must list at least one command`); continue }
    for (const words of list) {
      const problem = commandProblem(words)
      if (problem) say(`${key}: ${JSON.stringify(words)} ${problem}`)
    }
  }
  const commands = repo.commands ?? []
  if (!Array.isArray(commands)) say("commands must be a list")
  else for (const command of commands) {
    const problem = !isText(command) || /[;&|<>`$()*\\\n"'{}]/.test(command)
      ? "must be one plain command without shell symbols" : commandProblem(command.trim().split(/\s+/))
    if (problem) say(`commands: ${JSON.stringify(command)} ${problem}`)
  }
  return { ...repo, push: repo.push ?? false, draft_pr: repo.draft_pr ?? false, setup: repo.setup ?? [], commands }
}

function readFeature(feature, index, repos, problems) {
  if (!isTable(feature)) { problems.push(`feature ${index + 1} must be a section`); return null }
  const where = `feature ${isText(feature.id) ? feature.id : index + 1}`
  const say = (message) => problems.push(`${where} ${message}`)
  unknownKeys(feature, FEATURE_KEYS, where, problems)
  if (typeof feature.id !== "string" || !ID.test(feature.id)) say("id must use lowercase letters, digits and hyphens")
  if (!isText(feature.repo) || !Object.hasOwn(repos, feature.repo)) say(`repo ${JSON.stringify(feature.repo ?? "")} is not in this charter`)
  if (!isText(feature.goal)) say("goal is missing")
  for (const key of ["acceptance", "slices"]) if (!isTextList(feature[key]) || !feature[key].length) say(`${key} must list at least one item`)

  const paths = {}
  for (const key of ["files", "exclude"]) {
    paths[key] = []
    if (!Array.isArray(feature[key]) || (key === "files" && !feature[key].length)) {
      say(key === "files" ? "files must list at least one path" : "exclude is missing. Use [] when nothing is excluded")
      continue
    }
    for (const value of feature[key]) {
      const clean = cleanPath(value)
      if (!clean) say(`${key}: ${JSON.stringify(value)} is not a plain path inside the project`)
      else if (key === "files" && isProtectedPath(clean)) say(`files: "${value}" holds protected settings`)
      else paths[key].push(clean)
    }
  }
  const depends = feature.depends_on ?? []
  if (!isTextList(depends)) say("depends_on must list feature ids")
  if (feature.hidden !== undefined && !cleanPath(feature.hidden)) say("hidden must be a plain path beside the charter")
  return { ...feature, ...paths, depends_on: isTextList(depends) ? depends : [] }
}

function checkFeatureSet(features, problems) {
  const byId = new Map()
  for (const feature of features) {
    if (byId.has(feature.id)) problems.push(`duplicate feature id "${feature.id}"`)
    byId.set(feature.id, feature)
  }
  for (const [index, left] of features.entries()) {
    for (const right of features.slice(index + 1)) {
      if (left.repo !== right.repo) continue
      const shared = left.files.find((file) => right.files.some((other) => pathsOverlap(file, other)))
      if (shared) problems.push(`features ${left.id} and ${right.id} both use "${shared}"`)
    }
    for (const id of left.depends_on) if (!byId.has(id)) problems.push(`feature ${left.id} depends_on "${id}", which is not in this charter`)
  }
  // Remove features whose dependencies are settled. What remains is a cycle.
  const settled = new Set()
  const ready = (feature) => !settled.has(feature.id) && feature.depends_on.every((id) => settled.has(id) || !byId.has(id))
  for (let next = features.find(ready); next; next = features.find(ready)) settled.add(next.id)
  const left = [...byId.keys()].filter((id) => !settled.has(id))
  if (left.length) problems.push(`features ${left.join(", ")} depend on each other in a cycle`)
}

/** Parse and check a charter. Throws one CharterError that names every problem. */
export function readCharter(text, { startedAt }) {
  let raw
  try {
    raw = parseCharterSyntax(text)
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
    throw new CharterError([error.message])
  }
  const problems = []
  unknownKeys(raw, TOP_KEYS, "charter", problems)
  if (raw.version !== 1) problems.push("version must be 1")
  if (!isText(raw.confirmed_by)) problems.push("confirmed_by must name the owner")
  readExpiry(raw.expires, startedAt, problems)

  const section = (key) => {
    if (raw[key] === undefined || isTable(raw[key])) return raw[key] ?? {}
    problems.push(`${key} must be a section`)
    return {}
  }
  const allow = section("allow")
  for (const [key, value] of Object.entries(allow)) {
    if (key !== "same_lab_review") problems.push(`allow.${key} cannot be granted by a charter`)
    else if (typeof value !== "boolean") problems.push("allow.same_lab_review must be true or false")
  }
  const limits = section("limits")
  unknownKeys(limits, Object.keys(LIMITS), "limits", problems)
  const cleanLimits = {}
  for (const [key, [fallback, low, high]] of Object.entries(LIMITS)) {
    cleanLimits[key] = limits[key] ?? fallback
    if (!Number.isInteger(cleanLimits[key]) || cleanLimits[key] < low || cleanLimits[key] > high) {
      problems.push(`limits.${key} must be from ${low} to ${high}`)
    }
  }

  const slack = section("slack")
  unknownKeys(slack, ["channel", "channels"], "slack", problems)
  if (raw.slack !== undefined && !SLACK_CHANNEL.test(slack.channel ?? "")) problems.push("slack.channel must be a Slack channel ID")

  const repos = {}
  const places = new Map()
  for (const [name, value] of Object.entries(section("repos"))) {
    const repo = readRepo(name, value, problems)
    if (!repo) continue
    repos[name] = repo
    if (!isText(repo.path)) continue
    const place = path.resolve(repo.path)
    for (const [other, otherName] of places) {
      if (pathsOverlap(place, other)) problems.push(`repos ${otherName} and ${name} are in the same project folder`)
    }
    places.set(place, name)
  }
  const channels = slack.channels ?? {}
  if (!isTable(channels)) problems.push("slack.channels must be a section")
  else for (const [name, value] of Object.entries(channels)) {
    if (!Object.hasOwn(repos, name)) problems.push(`slack.channels: "${name}" is not a project of this charter`)
    if (!SLACK_CHANNEL.test(value)) problems.push(`slack.channels.${name} must be a Slack channel ID`)
  }
  const list = Array.isArray(raw.features) ? raw.features : []
  if (!list.length) problems.push("the charter needs at least one feature")
  const features = list.map((feature, index) => readFeature(feature, index, repos, problems)).filter(Boolean)
  checkFeatureSet(features, problems)

  if (problems.length) throw new CharterError(problems)
  return { ...raw, allow: { same_lab_review: allow.same_lab_review ?? false }, slack: raw.slack === undefined ? null : { channel: slack.channel, channels }, limits: cleanLimits, repos, features }
}

const ACTION_KEYS = {
  "same-lab-review": () => "allow.same_lab_review",
  "push-branch": (repo) => `repos.${repo}.push`,
  "draft-pr": (repo) => `repos.${repo}.draft_pr`,
}

/** Every permission this charter grants, by its setting name. */
export function grantedPermissions(charter) {
  const keys = charter.allow.same_lab_review ? ["allow.same_lab_review"] : []
  for (const [name, repo] of Object.entries(charter.repos)) {
    for (const key of ["push", "draft_pr"]) if (repo[key]) keys.push(`repos.${name}.${key}`)
  }
  return keys
}

/** The setting that permits `action` in `repo`, or null. */
export function charterPermission(charter, action, repo) {
  if (!Object.hasOwn(ACTION_KEYS, action) || !Object.hasOwn(charter.repos, repo)) return null
  const key = ACTION_KEYS[action](repo)
  return grantedPermissions(charter).includes(key) ? key : null
}

/** What the owner reads before they confirm. */
export function describeCharter(charter) {
  const yes = (value) => (value ? "yes" : "no")
  const lines = [
    `Ends: ${charter.expires}`,
    `Same-lab review when every other lab is out: ${yes(charter.allow.same_lab_review)}`,
    `Limits: ${charter.limits.workers} workers, ${charter.limits.slices_per_feature} slices before a pause`,
    `Fixes: until no finding of medium severity or above is open. After ${charter.limits.fix_rounds} rounds on one slice, other work goes first. The same number of failed checks in a row, plus one, stops the feature`,
    `Serious problems that the run finds: ${charter.limits.found_fixes ? `it may fix up to ${charter.limits.found_fixes} in each project, after the planned work there` : "it only reports them"}`,
    "Never: merge, push to a base branch, deploy, spend money, change permissions or credentials, skip checks, message anyone else",
    `Updates and your replies in Slack: ${charter.slack ? [`channel ${charter.slack.channel}`, ...Object.entries(charter.slack.channels).map(([name, id]) => `${name} in ${id}`)].join(", ") : "off"}`,
  ]
  for (const [name, repo] of Object.entries(charter.repos)) {
    lines.push("", `${name} (${repo.path}, base ${repo.base})`)
    lines.push(`  Builder: ${repo.builder}. Reviewers: ${repo.reviewers.join(", ")}`)
    lines.push(`  Branch push: ${yes(repo.push)}. Draft PR: ${yes(repo.draft_pr)}`)
    for (const [label, commands] of [["Setup", repo.setup], ["Checks", repo.checks]]) {
      if (commands.length) lines.push(`  ${label}: ${commands.map((words) => words.join(" ")).join("; ")}`)
    }
    if (repo.commands.length) lines.push(`  Builder may also run: ${repo.commands.join("; ")}`)
    for (const feature of charter.features.filter((entry) => entry.repo === name)) {
      const after = feature.depends_on.length ? `, after ${feature.depends_on.join(", ")}` : ""
      lines.push(`  - ${feature.id}: ${feature.goal} (${feature.slices.length} slices${after})`)
      lines.push(`    Files: ${feature.files.join(", ")}${feature.exclude.length ? `. Not: ${feature.exclude.join(", ")}` : ""}`)
    }
  }
  return lines.join("\n")
}

const digestOf = (text) => createHash("sha256").update(text).digest("hex")

/**
 * Save the exact text the owner confirmed. The digest goes into the ledger's
 * first event, so a later edit of the copy is found. Only the owner's `start`
 * command may call this (FR-007).
 */
export async function confirmCharter(runDir, text, { startedAt }) {
  const charter = readCharter(text, { startedAt })
  await fs.mkdir(runDir, { recursive: true, mode: 0o700 })
  try {
    await fs.writeFile(path.join(runDir, "charter.toml"), text, { flag: "wx", mode: 0o400 })
  } catch (error) {
    if (error.code !== "EEXIST") throw error
    throw new Error("This run already has a confirmed charter.", { cause: error })
  }
  return { charter, digest: digestOf(text) }
}

const amendedFile = (runDir, digest) => path.join(runDir, `charter-${digest}.toml`)
const same = (left, right) => JSON.stringify(left) === JSON.stringify(right)

/**
 * FR-060: what an amendment changes, for the owner to read, and its new
 * features. It may not touch what the run already works on: the projects, their
 * branches, setup and agents, and the text of each feature.
 */
export function compareCharters(before, after) {
  const problems = []
  const changes = []
  const rechecked = []
  const names = Object.keys(before.repos)
  if (!same(names, Object.keys(after.repos))) problems.push("an amendment cannot add or remove a project")
  else for (const name of names) {
    const [old, now] = [before.repos[name], after.repos[name]]
    // The copies of the project were made from these.
    for (const key of ["path", "base", "builder", "reviewers", "setup", "push", "draft_pr"]) if (!same(old[key], now[key])) problems.push(`repos.${name}.${key} cannot change during a run`)
    if (!same(old.checks, now.checks)) {
      rechecked.push(name)
      changes.push(`${name} checks: ${JSON.stringify(now.checks)}`)
    }
    const [added, removed] = [now.commands.filter((entry) => !old.commands.includes(entry)), old.commands.filter((entry) => !now.commands.includes(entry))]
    if (added.length) changes.push(`${name} builder may also run: ${added.join("; ")}`)
    if (removed.length) changes.push(`${name} builder may no longer run: ${removed.join("; ")}`)
  }
  const old = new Map(before.features.map((feature) => [feature.id, feature]))
  for (const feature of after.features) if (old.has(feature.id) && !same(old.get(feature.id), feature)) problems.push(`feature ${feature.id} cannot change during a run`)
  for (const id of old.keys()) if (!after.features.some((feature) => feature.id === id)) problems.push(`feature ${id} cannot be removed. Reject it when it waits for you`)
  for (const [key, value] of Object.entries(after.limits)) if (value !== before.limits[key]) changes.push(`${key}: ${before.limits[key]} to ${value}`)
  if (before.expires !== after.expires) changes.push(`ends: ${after.expires}`)
  if (!same(before.allow, after.allow)) changes.push(`same-lab review: ${after.allow.same_lab_review ? "yes" : "no"}`)
  if (!same(before.slack, after.slack)) changes.push(`Slack: ${after.slack ? JSON.stringify(after.slack) : "off"}`)
  if (before.confirmed_by !== after.confirmed_by) problems.push("confirmed_by cannot change during a run")
  const added = after.features.filter((feature) => !old.has(feature.id))
  if (problems.length) throw new CharterError(problems)
  return { changes, added, rechecked }
}

/**
 * Save an amendment that the owner confirmed. Only the owner's `amend` command
 * may call this (FR-007), one at a time. The file appears complete or not at
 * all, and a copy that an earlier attempt cut off is replaced.
 */
export async function saveAmendment(runDir, text) {
  const digest = digestOf(text)
  const file = amendedFile(runDir, digest)
  await fs.rm(`${file}.new`, { force: true })
  await fs.writeFile(`${file}.new`, text, { flag: "wx", mode: 0o400, flush: true })
  await fs.rename(`${file}.new`, file)
  return digest
}

/** Load the confirmed copy. `digest` must come from the ledger, not from this folder. */
export async function readConfirmedCharter(runDir, { digest, startedAt, now }) {
  if (!/^[0-9a-f]{64}$/.test(digest ?? "")) throw new Error("The charter digest is missing.")
  // FR-060: each amendment has a file of its own, so the first text is kept.
  const text = await fs.readFile(amendedFile(runDir, digest), "utf8").catch((error) => {
    if (error.code !== "ENOENT") throw error
    return fs.readFile(path.join(runDir, "charter.toml"), "utf8")
  })
  if (digestOf(text) !== digest) throw new Error("The confirmed charter was changed. Start nothing.")
  const charter = readCharter(text, { startedAt })
  return { charter, expired: now >= Date.parse(charter.expires) }
}
