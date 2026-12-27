// Internal local adapter. The trusted source enumerates reviewed changes in
// [from,to), supplies stable IDs and attests attachments. Its history epoch
// changes on rewrites, not on ordinary appends. No scanner runs under lock.
import { renderReport } from "./lesson-report.mjs"
import { randomUUID } from "node:crypto"

const week = 7 * 86_400_000
const defaults = ["ingestion", "retrieval", "evaluation"]

function valid(ok) {
  if (!ok) throw new Error("Coverage unavailable")
}

function synchronous(value) {
  if (value?.then) {
    Promise.resolve(value).catch(() => {})
    valid(false)
  }
  return value
}

function merge(items, batch, scope, text) {
  const byId = new Map(items.map(item => [item.id, item]))
  const seen = new Map()
  for (const raw of batch) {
    valid(raw && typeof raw.category === "string" && raw.category.trim())
    if (!scope.categories.includes(raw.category)) continue
    const id = text(raw.id)
    const prior = byId.get(id)
    if (raw.claim !== undefined) {
      valid(raw.verifiedLink === true && scope.claims.includes(text(raw.claim)))
      valid(!prior?.claim || prior.claim === raw.claim)
    }
    const item = { id, category: raw.category, revision: text(raw.revision), fingerprint: text(raw.fingerprint),
      claim: raw.claim ?? prior?.claim }
    valid(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(item.revision) && /^[a-f0-9]{64}$/.test(item.fingerprint))
    const previous = seen.get(id)
    valid(!previous || (item.revision === previous.revision && item.fingerprint === previous.fingerprint))
    seen.set(id, item)
    byId.set(id, item)
  }
  return [...byId.values()]
}

export function lessonReconciliation({ root, actor, claim, policy, canReport, historyVersion, scanChanges, write, text,
  snapshot, recheck, localReceipt }) {
  function access(source) {
    valid(root && text(actor) && text(claim) && text(source))
    function scopeOf() {
      const p = policy?.()
      valid(p?.missedLessonReport === true && p.capture === true && ["record", "recall"].includes(p.mode) &&
        p.reportMaintainer === actor && Array.isArray(p.destinations) && p.destinations.includes("local") &&
        Array.isArray(p.reportSources) && p.reportSources.includes(source))
      const list = values => {
        valid(Array.isArray(values))
        return Object.freeze([...new Set(values.map(v => text(v)))].sort())
      }
      const categories = list(p.reportCategories ?? defaults)
      valid(categories.length)
      return Object.freeze({ root, actor, claim, source, destination: "local", version: text(p.version),
        claims: list(p.reportClaims ?? []), categories })
    }
    const scope = scopeOf()
    const filters = JSON.stringify([scope.version, scope.claims, scope.categories])
    function guard() {
      valid(JSON.stringify(scopeOf()) === JSON.stringify(scope))
      valid(synchronous(canReport?.(scope)) === true)
      valid(JSON.stringify(scopeOf()) === JSON.stringify(scope))
    }
    guard()
    return { scope, filters, guard }
  }

  const receipts = new WeakMap()
  async function reconcileLessons(source, to = Date.now()) {
    try {
      valid(Number.isSafeInteger(to) && to >= week)
      const { scope, filters, guard } = access(source)
      const transaction = update => write((_notes, _version, _reviewer, _head, state, beforePublish) => {
        guard()
        state.coverage ??= []
        valid(Array.isArray(state.coverage))
        const rows = state.coverage.filter(row => row.source === source)
        valid(rows.length <= 1)
        return update(state, rows[0], beforePublish)
      }, "report", { guard, authorize: guard })

      // Persist the first unexamined interval even if the scanner crashes.
      // A concurrent completion or purge invalidates an older scan ticket.
      const prior = await transaction((state, row) => {
        if (row) return row
        const start = to - week
        const initial = { source, start, through: start, items: [], ticket: randomUUID(), filters }
        state.coverage.push(initial)
        return initial
      })
      valid(to >= prior.through)
      guard()
      const epoch = () => {
        try { return text(synchronous(historyVersion?.(scope))) } catch { return null }
      }
      let history, reason, items
      let from = prior.through
      try {
        history = epoch()
        valid(history)
        if (prior.filters !== filters) reason = "filters"
        else if (prior.history && history !== prior.history) reason = "history"
        if (reason) from = prior.start
        guard()
        const batch = await scanChanges({ ...scope, history, from, to })
        guard()
        valid(batch?.complete === true && batch.through === to && Array.isArray(batch.items) && !batch.gap)
        items = merge(reason ? [] : prior.items, batch.items, scope, text)
        valid(epoch() === history)
      } catch {
        guard()
        if (!history || history !== epoch()) {
          from = prior.start
          reason = "history"
        }
        guard()
        return { from: prior.start, through: from, to, incomplete: true, distinct: null, reason: reason ?? "gap" }
      }
      const result = await transaction((_state, row, beforePublish) => {
        valid(row?.ticket === prior.ticket)
        beforePublish(() => { valid(epoch() === history); guard() })
        Object.assign(row, { through: to, history, filters, items, ticket: randomUUID() })
        const distinct = new Set(items.map(item => item.claim ? "claim:" + item.claim : "external:" + item.id)).size
        const summary = { from: row.start, through: to, to, incomplete: false, distinct, reason }
        receipts.set(summary, row.ticket)
        return summary
      })
      guard()
      return result
    } catch {
      return null
    }
  }

  async function reportLessons(sources, { to = Date.now(), sample = 0 } = {}) {
    try {
      valid(Array.isArray(sources) && sources.length && Number.isSafeInteger(sample) && sample >= 0)
      const grants = [...new Set(sources)].map(access)
      const guard = () => grants.forEach(grant => grant.guard())
      const coverage = []
      const scans = []
      for (const { scope } of grants) {
        guard()
        const scan = await reconcileLessons(scope.source, to)
        guard()
        valid(scan)
        coverage.push({ source: scope.source, from: scan.from, through: scan.through, to,
          incomplete: scan.incomplete, reason: scan.reason })
        scans.push(scan)
      }
      const gaps = coverage.filter(row => row.incomplete)
      if (gaps.length) return { coverage, incomplete: true, changes: null, nominations: null, proposals: null,
        followUp: gaps.map(({ source }) => ({ source, assignee: actor, action: "rescan" })) }

      const report = await snapshot(guard, state => {
        function current() {
          guard()
          const rows = grants.map(({ scope, filters }, index) => {
            const row = state.coverage.find(entry => entry.source === scope.source)
            valid(row && row.filters === filters && row.ticket === receipts.get(scans[index]) &&
              row.history === synchronous(historyVersion(scope)) && row.through === to)
            return row
          })
          guard()
          return rows
        }
        const rows = current()
        const report = renderReport({ rows, state, scope: grants[0].scope, sample, recheck,
          receipt: claim => {
            guard()
            const value = synchronous(localReceipt?.({ root, actor, claim, destination: "local" }))
            guard()
            return value?.claim === claim ? value : null
          } })
        current()
        return report
      })
      guard()
      return { coverage, incomplete: false, ...report }
    } catch {
      return null
    }
  }

  return { reconcileLessons, reportLessons }
}
