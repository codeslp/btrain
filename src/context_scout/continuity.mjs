import { allowance, investigate } from "./ask.mjs"
import { coverage } from "./coverage.mjs"
import { schemaVersion, limits, ScoutError } from "./contract.mjs"
import { checkout, digest } from "./identity.mjs"
import { budget } from "./limits.mjs"
import { reader } from "./freshness.mjs"
import { refresh } from "./refresh.mjs"
import { checkStandalone, scopePath, within } from "./policy.mjs"
import { newId, store } from "./store.mjs"

const types = { implementation: "implementation", verification: "test", specification: "document", callers: "caller", history: "history" }
function initial(id, context, options) {
  const { scope = [], limit, mode, kind, criterion, history, profile, syntax, readLimit, timeoutMs = limits.timeoutMs } = options
  return { schemaVersion, id, revision: 0, binding: context.binding, scope: scope.map(scopePath),
    options: { limit, mode, kind, criterion, history, profile, syntax, readLimit, timeoutMs },
    expiresAt: Date.now() + 7 * 86400000, questions: [], spend: { searches: 0, bytes: 0, externalCalls: 0 } }
}

function present(record, files, operation, counts, conflicts, detail) {
  const criteria = [], observations = [], sources = [], gaps = [], stale = []
  for (const q of record.questions) {
    const keyId = key => q.id + "." + key
    for (const key of q.keys) criteria.push({ id: keyId(key), type: types[key], inputs: [key] })
    for (const warning of q.warnings) gaps.push(q.id + " · " + warning)
    if (q.historyOmitted) gaps.push(q.id + " · History needs a fresh lookup")
    for (const [index, ref] of q.refs.entries()) {
      const id = q.id + "." + (index + 1)
      const file = files.read(ref.path)
      if (!file || file.hash !== ref.hash) {
        stale.push(id)
        gaps.push(id + (file ? " · changed" : " · unavailable"))
        continue
      }
      const keys = ref.keys.map(keyId)
      sources.push({ id, path: ref.path, line: ref.line, kind: ref.kind, keys })
      observations.push({ id, locator: ref.path + ":" + ref.line, type: types[ref.keys[0]] ?? "document",
        authority: "lead", observedAt: 0, requires: {}, supports: keys, origin: { id: ref.path, revision: ref.hash } })
    }
  }
  if (conflicts) gaps.push("Unmerged entries skipped")
  const result = coverage({ task: { id: record.id, prompt: "Local leads", criteria }, observations,
    now: Date.now(), current: {}, scanComplete: !gaps.length })
  for (const item of result.criteria) {
    item.leads = sources.filter(s => s.keys.includes(item.id)).map(s => s.id)
    gaps.push(item.id + (item.leads.length ? " · unverified" : " · missing"))
  }
  const { id, revision, expiresAt, scope, spend } = record
  return { schemaVersion, operation, id, revision, expiresAt, scope, spend, persisted: true, mode: "local",
    tier: "targeted", reason: "Private local references only", partial: true, verified: false,
    limits: { ...allowance, timeoutMs: record.options.timeoutMs }, counts: { ...counts, checkedBytes: files.bytes },
    questions: record.questions.map(({ id, parent, created }) => ({ id, parent, created })),
    coverage: sources.length ? "leads" : "unknown", criteria: result.criteria, gaps, stale,
    sources: operation === "gaps" ? [] : sources, ...(detail === "audit" && { audit: result.sources }) }
}

export async function continuity(operation, options) {
  checkStandalone(process.env)
  const { repo = ".", task, signal, detail = "briefing" } = options
  if (!["briefing", "sources", "audit"].includes(detail)) throw new ScoutError("Invalid detail level.")
  const create = operation === "scout"
  const id = create ? newId() : options.id
  const started = Date.now()
  let resources = budget(options.timeoutMs ?? limits.timeoutMs, signal)
  const context = await checkout(repo, resources)
  const storage = store(context, id, create)
  if (operation === "forget") {
    // Forgetting skips the scope check below, so a restricted caller cannot.
    if (options.permitted) throw new ScoutError("A restricted caller cannot forget an investigation.")
    storage.forget()
    return { schemaVersion, operation, persisted: false, forgotten: true }
  }
  const record = create ? initial(id, context, options) : storage.load()
  // A caller with a narrower scope learns nothing about a wider investigation.
  if (!record || !within(record.scope, options.permitted ?? [])) throw new ScoutError("Investigation not found.", 1)
  if (!create) resources = budget(record.options.timeoutMs - (Date.now() - started), signal)
  if (Date.now() >= record.expiresAt) throw new ScoutError("Investigation expired. Start a new search.")
  if (options.revision !== undefined && String(record.revision) !== options.revision) {
    throw new ScoutError("Revision changed. Reopen first.", 1)
  }
  if (options.expectedTask && !record.questions.some(q => q.taskHash === digest(options.expectedTask))) {
    throw new ScoutError("The question does not match this investigation.")
  }
  let counts = { bytes: 0, scanned: 0, externalCalls: 0 }
  let changed = false
  const files = reader(context, record.scope, resources)
  if (operation === "refresh") {
    if (options.question && !task) throw new ScoutError("Supply the original task with a question ID.")
    changed = (await refresh(record, files, resources)) > 0
    if (task !== undefined) {
      const matches = record.questions.filter(q => q.taskHash === digest(task) && (!options.question || q.id === options.question))
      if (matches.length !== 1) throw new ScoutError("Match one original task. Use --question qN to disambiguate.")
      const [q] = matches
      const criterion = q.keys.filter(key => {
        const refs = q.refs.filter(r => r.keys.includes(key))
        return q.warnings.length || !refs.length || refs.some(r => files.read(r.path)?.hash !== r.hash)
      })
      if (criterion.length) {
        counts = await investigate(record, task, context, resources, { previous: q, criterion })
        changed = true
      }
    }
  } else if (create || operation === "ask") {
    const criterion = options.criterion ?? record.options.criterion
    const requested = JSON.stringify(criterion ?? [])
    if (!record.questions.some(q => q.taskHash === digest(task) && q.requested === requested)) {
      counts = await investigate(record, task, context, resources, { criterion, requested })
      changed = true
    }
  }
  if (changed) record.revision++
  const latest = changed ? await checkout(repo, resources) : context
  if (latest.binding !== context.binding) throw new ScoutError("Checkout changed during investigation.", 1)
  const report = present(record, latest === context ? files : reader(latest, record.scope, resources),
    operation, counts, latest.conflicts, detail)
  if (resources.stop() || Date.now() >= record.expiresAt) throw new ScoutError("Inspection interrupted or expired.", 1)
  if (latest !== context) report.counts.checkedBytes += files.bytes
  if (changed) storage.save(record, signal)
  else if (storage.load()?.revision !== record.revision) throw new ScoutError("Revision changed. Reopen first.", 1)
  return report
}
