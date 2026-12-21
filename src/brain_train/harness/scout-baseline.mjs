import { eligible, scopePath } from "../../context_scout/policy.mjs"

const stop = new Set("a an and are as at be by can do does for from how i in is it of on or our that the this to was what when where which who why with".split(" "))

// Run only on a reconstructed, permission-filtered snapshot. No shell interpolation.
export function baseline({ task, observations }) {
  if (observations.currentAccess === "revoked" || observations.redisclosure === false ||
      observations.read === "revoked" || observations.disclose === "revoked") return null
  const terms = [...new Set(task.toLowerCase().match(/[a-z0-9]+/g))].filter(t => t.length > 1 && !stop.has(t)).sort()
  const pattern = "\\b(?:" + terms.join("|") + ")\\b"
  return {
    command: terms.length ? ["rg", "--no-config", "--no-ignore", "--hidden", "--glob", "!.git",
      "--sort", "path", "-n", "-i", "-e", pattern, "."] : [],
    history: observations.history === "none" ? [] : ["log", "--format=%H%x09%s", "HEAD"],
    limit: 5,
  }
}

// Only the private evaluator retains passages. Never add them to the scenario registry.
export function record(plan, { base, repo, command, sources, commits = [], error }) {
  if (plan.withheld) return { id: plan.id, withheld: true, sources: [], commits: [] }
  if (repo !== plan.repo || base !== plan.base || JSON.stringify(command) !== JSON.stringify(plan.command)) {
    throw new Error("Native replay differs from the pinned plan")
  }
  if (!Array.isArray(sources) || sources.length > plan.limit || sources.some(hit =>
    typeof hit.path !== "string" || scopePath(hit.path) !== hit.path || hit.path.includes("\\") ||
    !eligible(hit.path, plan.scopes) || !Number.isInteger(hit.line) || hit.line < 1 ||
    typeof hit.text !== "string" || hit.text.length > 8192)) throw new Error("Invalid native passage")
  if (!Array.isArray(commits) || commits.length > plan.limit || commits.some(c =>
    !plan.history.length || !/^[a-f0-9]{40}$/.test(c.sha))) throw new Error("Invalid native revision")
  return { id: plan.id, ...(repo && { repo }), base, command, scopes: plan.scopes, history: plan.history,
    sources: sources.map(({ path, line, text }) => ({ path, line, text })),
    commits: commits.map(({ sha }) => ({ sha })), ...(error && { error: true }) }
}
