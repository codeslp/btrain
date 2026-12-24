// Spec 029 FR-054-FR-059: problems that a builder or reviewer noticed outside
// its own work. The report of a problem is evidence. It is never an instruction,
// and it starts work only within the number of fixes that the charter allows.

import { cleanPath, isProtectedPath, isTestPath, pathsOverlap } from "./charter.mjs"

export const SERIOUS = "it loses or damages data, exposes private data, breaks security, or gives people wrong results"
const MAX_PER_JOB = 5
const MAX_FILES = 10
// These decide what the checks do, so a fix could pass by weakening them. A name
// without an extension can be a folder.
const CHECK_FILE = /(?:^|\/)(?:(?:package(?:-lock)?|composer|deno)\.json|(?:pyproject|cargo)\.toml|setup\.(?:cfg|py)|conftest\.py|(?:claude|agents)\.md|tsconfig[^/]*|[^/]*\.config\.[^/]+|[^/]*\.lock|\.[^/]*|[^/.]+)$/i
const DONE = ["ready", "parked", "accepted", "rejected"]
const SPECIAL = /[\s\p{Cc}]+/gu

const oneLine = (value, max) => String(value ?? "").replace(SPECIAL, " ").trim().slice(0, max)

/** The usable reports of one job. Text that is not complete is dropped. */
export function cleanProblems(list) {
  return (Array.isArray(list) ? list : []).map((item) => ({
    severity: item?.severity === "serious" ? "serious" : "minor",
    title: oneLine(item?.title, 160), evidence: oneLine(item?.evidence, 1200), suggestion: oneLine(item?.suggestion, 800),
    files: [...new Set((Array.isArray(item?.files) ? item.files : []).map((file) => cleanPath(oneLine(file, 300).replace(/^`|`$/g, ""))).filter(Boolean))].slice(0, MAX_FILES),
  })).filter(({ title, evidence }) => title && evidence).slice(0, MAX_PER_JOB)
}

/**
 * A reviewer can add `FOUND[serious] title | evidence | fix | files` after its
 * verdict. The summary itself stays whole, because a reviewer can also use this
 * form for a change that it asks for.
 */
export function readProblems(summary) {
  const [, ...parts] = String(summary ?? "").split(/\bFOUND\[(serious|minor)\]/i)
  const list = []
  for (let index = 0; index < parts.length; index += 2) {
    const [title, evidence, suggestion, files = ""] = parts[index + 1].split(/\s*(?<!\|)\|(?!\|)\s*/)
    // Shown to the owner, but never enough to start work.
    const severity = evidence?.trim() ? parts[index].toLowerCase() : "minor"
    list.push({ severity, title, evidence: evidence?.trim() || "The reviewer gave none", suggestion, files: files.trim().replace(/\.$/, "").split(/\s*,\s*/) })
  }
  return cleanProblems(list)
}

// Only the same words in the same order. Two entries for one problem cost the
// owner a moment, but a wrong match would hide a problem.
const sameTitle = (left, right) => {
  const [a, b] = [left, right].map(({ title }) => title.toLowerCase().match(/[\p{L}\p{N}]+/gu)?.join(" ") ?? title)
  return a === b
}

/** Add what a job reported to the run's list. The same problem is listed once. */
export function recordProblems(state, { feature, job, seq, at, list }) {
  const { repo } = state.features[feature]
  for (const item of cleanProblems(list)) {
    const known = state.problems.find((entry) => entry.repo === repo && sameTitle(entry, item))
    if (!known) { state.problems.push({ id: `p${state.problems.length + 1}`, repo, feature, job, seq, at, seen: 1, fix: null, ...item }); continue }
    known.seen += 1
    if (known.severity === "minor" && item.severity === "serious") Object.assign(known, { severity: "serious", seq })
    if (!known.fix) known.files = [...new Set([...known.files, ...item.files])].slice(0, MAX_FILES)
  }
}

const PLAN_FIRST = "The planned work comes first"
export const isFix = (feature) => Boolean(feature.problem)

/** A feature that can still move without the owner. */
function canMove(state, feature, seen = new Set()) {
  if (DONE.includes(feature.state) || seen.has(feature.id)) return false
  if (feature.state !== "queued") return true
  // One that waits for the owner to accept something does not hold up a fix.
  return feature.dependsOn.every((id) => state.features[id].state === "accepted" || canMove(state, state.features[id], new Set([...seen, feature.id])))
}

/** Why the factory may not fix this problem now, or "". */
export function fixProblem(state, problem) {
  const limit = state.limits.found_fixes ?? 0
  const here = Object.values(state.features).filter((feature) => feature.repo === problem.repo)
  if (!limit) return "The charter allows no fixes for problems that are found"
  if (problem.fix) return "It is being fixed"
  if (problem.severity !== "serious") return "It is not serious"
  if (!problem.files.some(isTestPath) || problem.files.every(isTestPath)) return "The report does not name both a source file and a test file"
  if (problem.files.some(isProtectedPath)) return "It needs a protected file"
  if (problem.files.some((file) => CHECK_FILE.test(file))) return "It names a folder or a file that decides how the checks run"
  const other = here.find((feature) => feature.files.some((file) => problem.files.some((mine) => pathsOverlap(file, mine))))
  if (other) return `${other.id} uses the same files`
  if (here.filter(isFix).length >= limit) return `The charter allows ${limit} such ${limit === 1 ? "fix" : "fixes"} in this project`
  if (here.some((feature) => !isFix(feature) && canMove(state, feature))) return PLAN_FIRST
  return ""
}

/** True when a fix has passed its checks and review. */
export const isFixed = (state, problem) => ["ready", "accepted", "changed"].includes(state.features[problem.fix]?.state)

/** What became of a problem, for the owner. */
export function problemFate(state, problem) {
  const ended = state.status === "ended"
  if (!problem.fix) {
    const reason = fixProblem(state, problem)
    return `Not fixed. ${reason && !(ended && reason === PLAN_FIRST) ? reason : ended ? "The run ended first" : "The factory fixes it next, unless a session of yours holds its files"}.`
  }
  const now = state.features[problem.fix].state
  if (now === "ready") return `A fix is ready in ${problem.fix}. You decide on it.`
  if (now === "accepted" || now === "changed") return `You took the fix in ${problem.fix}.`
  if (now === "rejected") return `Not fixed. You rejected ${problem.fix}.`
  if (now === "parked") return `Not fixed. ${problem.fix} stopped with a question for you.`
  return ended ? `Not fixed. The run ended before ${problem.fix} was done.` : `Not fixed yet. ${problem.fix} is in work.`
}

const fixId = ({ id, title }) => `fix-${id}-${title.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 32)}`.replace(/-+$/, "")

/** The work order for one fix, in the form of a charter's feature. `repo` is the charter's project. */
export function fixSpec(problem, repo) {
  // Only a whole path counts. The word "test" in `npm test` is not the folder.
  const programs = (repo?.checks ?? []).flat().map(cleanPath).filter((file) => problem.files.includes(file) && !isTestPath(file))
  return {
    id: fixId(problem), repo: problem.repo, goal: `Fix a problem that was found during the run: ${problem.title}`, files: problem.files, exclude: [...new Set(programs)], depends_on: [],
    acceptance: ["A new or changed test fails without the fix and passes with it", "The reported problem no longer happens", "No other behavior changes"],
    slices: ["First write a test that shows the reported problem. Then make the smallest fix"],
    report: `${problem.title}\n\nEvidence: ${problem.evidence}\n\nSuggested fix: ${problem.suggestion || "None."}`,
  }
}

/** The work order of a feature, from the charter or from a found problem. */
export function specOf(charter, state, id) {
  const problem = state.problems.find((entry) => entry.fix === id)
  return problem ? fixSpec(problem, charter.repos[problem.repo]) : charter.features.find((entry) => entry.id === id)
}

/** What an agent need not report again. */
export function knownWork(state, charter, { id }) {
  // A review by another lab uses a clone with another name.
  const { repo } = state.features[id]
  return [
    ...state.problems.filter((entry) => entry.repo === repo).map(({ title }) => title),
    ...charter.features.filter((entry) => entry.repo === repo && entry.id !== id).map(({ goal }) => oneLine(goal, 160)),
  ]
}
