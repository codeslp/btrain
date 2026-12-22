export const schemaVersion = 1

export class ScoutError extends Error {
  constructor(message, status = 2) {
    super(message)
    this.status = status
  }
}

// Internal source metadata. Discovery returns leads, never a test verdict.
export const trackedText = Object.freeze({
  id: "tracked-text",
  capabilities: ["identifier", "phrase", "terms"],
  availability: "local Git worktree",
  external: false,
  cost: 0,
  freshness: "read current working files on each invocation",
  cancellation: "shared deadline and abort signal for scans and Git children",
  results: "ranked file and line references, matched terms, optional symbol and explicit gaps",
})

export const limits = Object.freeze({
  lineChars: 8192,
  fileBytes: 2 * 1024 * 1024,
  childBytes: 32 * 1024 * 1024,
  totalBytes: 32 * 1024 * 1024,
  timeoutMs: 15000,
})

// Private, in-memory records. Only the host can supply verified observations.
// Construct explicit fields so source bodies and lane decisions cannot leak through.
const freeze = Object.freeze
const types = ["document", "implementation", "test", "execution", "caller", "history"]

function ensure(valid) {
  if (!valid) throw new ScoutError("Invalid schema 1 evidence record")
}

function record(value) {
  ensure(value && typeof value === "object" && !Array.isArray(value))
  ensure(value.schemaVersion === undefined || value.schemaVersion === schemaVersion)
  return value
}

function label(value) {
  ensure(typeof value === "string" && value.trim() && value.length <= limits.lineChars && !/\p{Cc}/u.test(value))
  return value
}

function choice(value, allowed) {
  ensure(allowed.includes(value))
  return value
}

function count(value, max = Number.MAX_SAFE_INTEGER) {
  ensure(Number.isSafeInteger(value) && value >= 0 && value <= max)
  return value
}

function list(values, convert = label) {
  ensure(Array.isArray(values) && values.length <= 256)
  return freeze(Array.from(values, item => convert(item)))
}

export function criterion(value) {
  const { id, type, inputs, checks = [] } = record(value)
  const result = { id: label(id), type: choice(type, types), inputs: list(inputs), checks: list(checks) }
  ensure(inputs.length && (type !== "execution" || checks.length))
  return freeze(result)
}

export function question(value) {
  const { id, prompt, criteria } = record(value)
  const required = list(criteria, criterion)
  ensure(required.length && new Set(required.map(item => item.id)).size === required.length)
  return freeze({ schemaVersion, id: label(id), prompt: label(prompt), criteria: required })
}

export function origin(value) {
  if (value === null) return null
  const { id, revision } = record(value)
  return freeze({ id: label(id), revision: label(revision) })
}

export function observation(value, task) {
  const { id, locator, type, authority, check = null, requires, observedAt, expiresAt = null,
    supports = [], contradicts = [] } = record(value)
  const ids = task.criteria.map(item => item.id)
  const reference = key => choice(key, ids)
  ensure(requires && typeof requires === "object" && !Array.isArray(requires))
  const pairs = list(Object.entries(requires), ([key, fingerprint]) => [label(key), label(fingerprint)])
  return freeze({
    schemaVersion, id: label(id), origin: origin(value.origin), locator: label(locator),
    type: choice(type, types), authority: choice(authority, ["host", "local", "lead"]),
    check: check === null ? null : label(check), requires: freeze(Object.fromEntries(pairs)),
    observedAt: count(observedAt), expiresAt: expiresAt === null ? null : count(expiresAt),
    supports: list(supports, reference), contradicts: list(contradicts, reference),
  })
}

export function gap(criterionId, reason) {
  return freeze({ criterion: label(criterionId), reason: choice(reason, [
    "missing", "unavailable", "cancelled", "deadline", "refused", "unknown-origin",
    "incomplete", "contradicted", "stale", "truncated", "unverified",
  ]) })
}

export function receipt(value) {
  const { investigation, revision, question, support, contrary, stale, gaps, checks, counts } = record(value)
  const bounds = record(value.limits)
  const budget = Object.fromEntries(Object.entries(limits).map(([key, max]) => {
    ensure(count(bounds[key], max) > 0)
    return [key, bounds[key]]
  }))
  record(counts)
  return freeze({
    schemaVersion, investigation: label(investigation), revision: count(revision), question: label(question),
    support: list(support), contrary: list(contrary), stale: list(stale), checks: list(checks),
    gaps: list(gaps, item => gap(record(item).criterion, item.reason)), limits: freeze(budget),
    counts: freeze({ bytes: count(counts.bytes, budget.totalBytes), externalCalls: count(counts.externalCalls, 0) }),
  })
}
