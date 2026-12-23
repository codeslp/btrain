// Optional compatibility with evidence recorded by Pronto. Everything here is
// supplied by the caller. Nothing opens a store, contacts a service, follows a
// link or runs an instruction found in the evidence.
import { ScoutError } from "../../context_scout/contract.mjs"
import { coverage } from "../../context_scout/coverage.mjs"

export const exercise = Object.freeze({ id: "context-scout-coverage", version: 1 })
const refuse = reason => { throw new ScoutError("Partner evidence refused · " + reason) }

// What each criterion of version 1 needs. A new criterion needs a new version.
const criteria = {
  "documented-rule": { type: "document", authority: "local", check: null },
  "current-test": { type: "execution", authority: "host", check: "no-write" },
}

function fields(value, allowed, name) {
  if (!value || typeof value !== "object" || Array.isArray(value)) refuse(name + " is not a record")
  // The field name is the partner's text, so it is not repeated.
  if (Object.keys(value).some(key => !allowed.includes(key))) refuse(name + " has a field that is not permitted")
  return value
}
const text = (value, name) => typeof value === "string" && value && value.length <= 1000 && !/\p{Cc}/u.test(value) ? value : refuse(name + " is not plain text")
// A record with free names. Each name becomes output, so it is plain text too.
const entries = (value, name) => Object.entries(fields(value, Object.keys(value ?? {}), name)).map(([key, item]) => [text(key, name), item])
const revisions = (value, name) => Object.fromEntries(entries(value, name).map(([key, revision]) => [key, text(revision, name)]))
const names = (value, name) => Array.isArray(value) && value.length <= 64 ? value.map(item => text(item, name)) : refuse(name + " is not a list")

// Accept the inputs of one pinned exercise. A record that still carries its
// expected answers, or anything else, is refused rather than trimmed.
export function readExercise(value) {
  const { id, version, inputs } = fields(value, ["id", "version", "inputs"], "exercise")
  if (id !== exercise.id || version !== exercise.version) refuse("unknown exercise or version")
  const given = fields(inputs, ["question", "criteria", "origins", "results", "steps"], "inputs")
  const required = names(given.criteria, "criteria")
  if (!required.length || required.some(key => !Object.hasOwn(criteria, key))) refuse("unknown criterion")
  const origins = new Map(entries(given.origins, "origins").map(([key, origin]) => {
    const { observation, supports, requires } = fields(origin, ["observation", "supports", "requires"], "origin")
    if (!required.includes(supports)) refuse("origin supports an unknown criterion")
    text(observation, "observation")
    return [key, { supports, requires: revisions(requires, "requires") }]
  }))
  const results = new Map(entries(given.results, "results"))
  if ([...results.values()].some(origin => !origins.has(origin))) refuse("result has an unknown origin")
  if (!Array.isArray(given.steps) || !given.steps.length || given.steps.length > 16) refuse("steps is not a list")
  const seen = new Set()
  const steps = given.steps.map(step => {
    const { id, add, revisions: current } = fields(step, ["id", "add", "revisions"], "step")
    const added = names(add, "add")
    if (added.some(name => !results.has(name))) refuse("step adds an unknown result")
    for (const name of added) {
      if (seen.has(name)) refuse("step repeats a result")
      seen.add(name)
    }
    return { id: text(id, "step"), add: added, revisions: revisions(current, "revisions") }
  })
  return { question: text(given.question, "question"), required, origins, results, steps }
}

function observe(name, { origins, results }, now) {
  const origin = results.get(name)
  const { supports, requires } = origins.get(origin)
  return { id: name, locator: name, ...criteria[supports], origin: { id: origin, revision: JSON.stringify(requires) },
    requires, observedAt: now, supports: [supports] }
}

// Evaluate each step with the same coverage rules local evidence uses.
export function evaluate(item, { now = 0, contradicts = [] } = {}) {
  const task = { id: exercise.id, prompt: item.question, criteria: item.required.map(id => {
    const inputs = [...item.origins.values()].filter(origin => origin.supports === id).flatMap(origin => Object.keys(origin.requires))
    return { id, type: criteria[id].type, inputs: [...new Set(inputs)], checks: criteria[id].check ? [criteria[id].check] : [] }
  }) }
  const seen = []
  return item.steps.map(step => {
    seen.push(...step.add)
    const observations = seen.map(name => {
      const source = observe(name, item, now)
      return contradicts.includes(name) ? { ...source, contradicts: source.supports, supports: [] } : source
    })
    const report = coverage({ task, observations, current: step.revisions, now })
    const originOf = id => item.results.get(id), stale = new Set(report.stale.map(originOf))
    const having = test => report.criteria.filter(({ state }) => test(state)).map(({ id }) => id)
    return { id: step.id, complete: report.complete,
      covered: having(state => state === "supported"),
      missing: having(state => state !== "supported"),
      conflicts: having(state => state === "contradicted"),
      eligibleOrigins: new Set(seen.map(originOf).filter(origin => !stale.has(origin))).size, stale: [...stale] }
  })
}

const kinds = ["release", "decision", "quality", "notebook"]

// Show a scoped reference only after its owner confirms it now. The caller's
// check gets the reference and returns its current standing. A reference grants
// no access, and a Notebook result can be read here but never run or refreshed.
export async function exposeReferences(references, { project, reader, check, now }) {
  if (!Array.isArray(references) || references.length > 32) refuse("references is not a list")
  const shown = [], gaps = []
  for (const value of references) {
    const { kind, id, revision, scope, audience, expiresAt } = fields(value, ["kind", "id", "revision", "scope", "audience", "expiresAt"], "reference")
    if (!kinds.includes(kind) || !Number.isSafeInteger(expiresAt)) refuse("reference is incomplete")
    const reference = Object.freeze({ kind, id: text(id, "reference"), revision: text(revision, "reference") })
    const permitted = names(scope, "scope").includes(project) && names(audience, "audience").includes(reader) && now < expiresAt
    let standing = "withheld"
    if (permitted) {
      try { standing = await check(reference) } catch { standing = "unavailable" }
    }
    // A gap names the kind only. The rest may be what was withdrawn.
    if (standing === "current") shown.push(reference)
    else gaps.push(`${kind} reference · ${standing === "unavailable" ? "unavailable" : "withheld"}`)
  }
  return Object.freeze({ references: Object.freeze(shown), gaps: Object.freeze(gaps), actions: Object.freeze([]) })
}
