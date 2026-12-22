import { ScoutError } from "./contract.mjs"

const prompts = {
  implementation: "Where is the current behavior defined?",
  callers: "Which callers rely on it?",
  verification: "Which test or check demonstrates the behavior?",
  history: "What change introduced the behavior?",
  specification: "Which requirement constrains this decision?",
}
const defaults = {
  routine: [],
  feature: ["implementation", "callers", "verification"],
  regression: ["implementation", "verification", "history"],
  migration: ["implementation", "verification", "specification"],
  specification: ["specification", "history"],
  review: ["implementation", "verification", "specification"],
}

// Whole requests only. Extra instructions and unspecified objects need a search.
const copyTarget = /^(?:(?:a|an|the|this) )?(?:local |single )?(?:readme(?:\.md)?(?: heading)?|docs?|documentation|comments?|docstring|heading|button label|label|tooltip|help text|markdown file|paragraph|sentence|caption|title|text)$/

function routine(task) {
  const text = task.trim().toLowerCase().replace(/[.!]$/, "").replace(/^please /, "").replace(/\s+/g, " ")
  const edit = /^(?:fix|correct|remove|clean up|adjust|tidy)(?: a| the)? (?:spelling typo|typos?|spelling(?: mistake| error)?|punctuation|capitalization|grammar|trailing (?:whitespace|spaces)|extra spaces|whitespace|formatting)(?: (?:in|on|from|of|for) (.+))?$/.exec(text)
  if (edit) return edit[1] ? copyTarget.test(edit[1]) : /\b(?:typos?|spelling)\b/.test(text)
  const copy = /^(?:reword|rephrase|polish|proofread|capitalize) (.+)$/.exec(text)
  return !!copy && copyTarget.test(copy[1])
}

function infer(task) {
  if (routine(task)) return "routine"
  if (/\b(regression|bug|incident|broke)\b/i.test(task)) return "regression"
  if (/\b(migrat\w*|permission|access)\b/i.test(task)) return "migration"
  if (/\b(review|audit)\b/i.test(task)) return "review"
  if (/\b(specification|requirements?)\b/i.test(task)) return "specification"
  return "feature"
}

export function questions(task, kind, criterion, history, mode) {
  const selected = kind ?? (mode === "auto" ? infer(task) : "feature")
  if (!Object.hasOwn(defaults, selected)) throw new ScoutError("Unknown task kind.")
  const keys = new Set(criterion.length ? criterion : defaults[selected])
  if (history) keys.add("history")
  for (const key of keys) {
    if (!Object.hasOwn(prompts, key)) throw new ScoutError("Unknown criterion.")
  }
  return { kind: selected, keys: [...keys], tier: keys.size ? "targeted" : "none",
    reason: keys.size ? (kind ? "Requested local criteria" : "Local task cues") : "Narrow routine work" }
}

export function briefing(plan, sources, commits) {
  const links = {
    implementation: h => h.kind === "source" && h.role !== "import",
    callers: h => h.role === "caller",
    verification: h => h.kind === "test",
    specification: h => h.spec || h.specRef,
  }
  return plan.keys.map(key => {
    const leads = key === "history" ? commits.map(c => c.sha) : sources.filter(links[key]).map(h => h.id)
    return { key, leads, ...(leads.length ? {} : { gap: "No " + key + " lead", next: prompts[key] }) }
  })
}
