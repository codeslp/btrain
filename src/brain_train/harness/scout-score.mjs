// Run separately from the reader. Absent or interrupted results count as misses.
function location(source, target) {
  if (source.path !== target.path) return false
  if (target.start !== undefined || target.end !== undefined) {
    return Number.isInteger(target.start) && Number.isInteger(target.end) &&
      target.start <= source.line && source.line <= target.end
  }
  if (target.line === undefined || source.line === target.line) return true
  if (!target.span || !source.span) return false
  const { start, end } = source.span
  return Number.isInteger(start) && Number.isInteger(end) && start >= 1 && end - start < 7 &&
    start <= source.line && source.line <= end && start <= target.line && target.line <= end
}

function hit(row, targets) {
  if (!row || row.error) return false
  return targets.some(t => t.sha
    ? row.commits?.slice(0, 5).some(c => c.sha === t.sha)
    : row.sources?.slice(0, 5).some(s => location(s, t)))
}

export function score(cases, baseline, candidate, key) {
  const totals = Object.create(null)
  const ids = new Set(cases.map(c => c.id))
  if (ids.size !== cases.length) throw new Error("Duplicate cases")
  const index = rows => {
    const entries = new Map(rows.map(r => [r.id, r]))
    if (entries.size !== rows.length || rows.some(r => !ids.has(r.id))) throw new Error("Invalid comparison IDs")
    return entries
  }
  const before = index(baseline)
  const after = index(candidate)
  const labels = index(key)
  for (const c of cases) {
    const criteria = labels.get(c.id)?.criteria
    if (!criteria || !Object.keys(criteria).length) throw new Error("Missing independent criteria")
    const group = totals[c.group] ??= Object.create(null)
    for (const [name, targets] of Object.entries(criteria)) {
      const counts = group[name] ??= { total: 0, baseline: 0, candidate: 0, losses: 0, gains: 0 }
      const a = hit(before.get(c.id), targets)
      const b = hit(after.get(c.id), targets)
      counts.total++
      if (a) counts.baseline++
      if (b) counts.candidate++
      if (a && !b) counts.losses++
      if (b && !a) counts.gains++
    }
  }
  return totals
}

const local = ["routine", "discovery", "history", "evidence", "reuse"]
const tally = () => ({ total: 0, baseline: 0, candidate: 0, losses: [], gains: [] })

function compare(counts, name, before, after) {
  counts.total++
  if (before) counts.baseline++
  if (after) counts.candidate++
  if (before && !after) counts.losses.push(name)
  if (after && !before) counts.gains.push(name)
}

// Retrieval asks whether the right place was found. Investigation asks what was
// done with it. Report them apart, over every local case, naming each loss.
export function report(cases, baseline, candidate, key) {
  const chosen = cases.filter(entry => local.includes(entry.group))
  for (const group of local) {
    if (chosen.filter(entry => entry.group === group).length !== 5) throw new Error("Expected five " + group + " cases")
  }
  const ids = new Set(chosen.map(entry => entry.id))
  const pick = rows => rows.filter(row => ids.has(row.id))
  const labels = new Map(pick(key).map(row => [row.id, row]))
  const before = new Map(pick(baseline).map(row => [row.id, row])), after = new Map(pick(candidate).map(row => [row.id, row]))
  const located = chosen.filter(entry => labels.get(entry.id)?.criteria)
  const investigation = { skips: tally(), unsafeSkips: tally(), coverage: tally(), withheld: tally() }
  for (const { id } of chosen) {
    const expect = labels.get(id)?.expect
    if (!expect && !labels.get(id)?.criteria) throw new Error("Missing independent label")
    const a = before.get(id), b = after.get(id)
    const done = row => Boolean(row) && !row.error
    const action = row => done(row) && row.investigation?.action
    if (expect?.action === "skip") compare(investigation.skips, id, action(a) === "skip", action(b) === "skip")
    if (expect?.action === "search") compare(investigation.unsafeSkips, id, action(a) === "skip", action(b) === "skip")
    for (const item of expect?.covered ?? []) {
      const has = row => done(row) && row.investigation?.covered?.includes(item)
      compare(investigation.coverage, id + "." + item, has(a), has(b))
    }
    for (const path of expect?.withheld ?? []) {
      const kept = row => done(row) && !row.sources.some(source => source.path === path)
      compare(investigation.withheld, id + "." + path, kept(a), kept(b))
    }
  }
  const spend = rows => [...rows.values()].reduce((sum, row) => {
    for (const name of Object.keys(sum)) sum[name] += row.investigation?.[name] ?? 0
    return sum
  }, { bytes: 0, externalCalls: 0, reread: 0 })
  const unfinished = rows => chosen.filter(({ id }) => !rows.get(id) || rows.get(id).error).map(({ id }) => id)
  return {
    cases: { local: chosen.length, excluded: cases.length - chosen.length, located: located.length },
    retrieval: score(located, baseline.filter(row => located.some(entry => entry.id === row.id)),
      candidate.filter(row => located.some(entry => entry.id === row.id)), key.filter(row => located.some(entry => entry.id === row.id))),
    investigation, spend: { baseline: spend(before), candidate: spend(after) },
    unfinished: { baseline: unfinished(before), candidate: unfinished(after) },
  }
}
