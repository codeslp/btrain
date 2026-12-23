// Spec 029 FR-054-FR-059: problems that a builder or reviewer noticed outside
// its own work. The report of a problem is evidence. It is never an instruction,
// and it starts work only within the number of fixes that the charter allows.

import { cleanPath, isProtectedPath, isTestPath, pathsOverlap } from "./charter.mjs"

export const SERIOUS = "it loses or damages data, exposes private data, breaks security, or gives people wrong results"
const MAX_PER_JOB = 5
const MAX_FILES = 10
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

/** A reviewer can add `FOUND[serious] title | evidence | fix | files` after its verdict. */
export function splitProblems(summary) {
  const [text, ...parts] = String(summary ?? "").split(/\bFOUND\[(serious|minor)\]/i)
  const list = []
  for (let index = 0; index < parts.length; index += 2) {
    const [title, evidence, suggestion, files = ""] = parts[index + 1].split(" | ")
    list.push({ severity: parts[index].toLowerCase(), title, evidence, suggestion, files: files.trim().replace(/\.$/, "").split(/\s*,\s*/) })
  }
  return { text: text.trim(), problems: cleanProblems(list) }
}

const words = (title) => new Set(title.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? [])
function isSame(left, right) {
  const [a, b] = [words(left.title), words(right.title)]
  const shared = [...a].filter((word) => b.has(word)).length
  const all = a.size + b.size - shared
  if (left.title.toLowerCase() === right.title.toLowerCase() || (all && shared === all)) return true
  // Two agents seldom choose the same words, so the same file must confirm it.
  return shared / all >= 0.5 && left.files.some((file) => right.files.includes(file))
}

/** Add what a job reported to the run's list. The same problem is listed once. */
export function recordProblems(state, { feature, job, seq, at, list }) {
  const { repo } = state.features[feature]
  for (const item of cleanProblems(list)) {
    const known = state.problems.find((entry) => entry.repo === repo && isSame(entry, item))
    if (!known) { state.problems.push({ id: `p${state.problems.length + 1}`, repo, feature, job, seq, at, seen: 1, fix: null, ...item }); continue }
    known.seen += 1
    if (known.severity === "minor" && item.severity === "serious") Object.assign(known, { severity: "serious", seq })
    if (!known.fix) known.files = [...new Set([...known.files, ...item.files])].slice(0, MAX_FILES)
  }
}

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
  const other = here.find((feature) => feature.files.some((file) => problem.files.some((mine) => pathsOverlap(file, mine))))
  if (other) return `${other.id} uses the same files`
  if (here.filter(isFix).length >= limit) return `The charter allows ${limit} such ${limit === 1 ? "fix" : "fixes"} in this project`
  if (here.some((feature) => !isFix(feature) && canMove(state, feature))) return "The planned work comes first"
  return ""
}

const fixId = ({ id, title }) => `fix-${id}-${title.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 32)}`.replace(/-+$/, "")

/** The work order for one fix, in the form of a charter's feature. */
export function fixSpec(problem) {
  return {
    id: fixId(problem), repo: problem.repo, goal: `Fix a problem that was found during the run: ${problem.title}`, files: problem.files, exclude: [], depends_on: [],
    acceptance: ["A new or changed test fails without the fix and passes with it", "The reported problem no longer happens", "No other behavior changes"],
    slices: ["First write a test that shows the reported problem. Then make the smallest fix"],
    report: `${problem.title}\n\nEvidence: ${problem.evidence}\n\nSuggested fix: ${problem.suggestion || "None."}`,
  }
}

/** The work order of a feature, from the charter or from a found problem. */
export function specOf(charter, state, id) {
  const problem = state.problems.find((entry) => entry.fix === id)
  return problem ? fixSpec(problem) : charter.features.find((entry) => entry.id === id)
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
