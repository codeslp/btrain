// Run separately from the reader. Absent or interrupted results count as misses.
function hit(row, targets) {
  if (!row || row.error) return false
  return targets.some(t => t.sha
    ? row.commits?.slice(0, 5).some(c => c.sha === t.sha)
    : row.sources?.slice(0, 5).some(s => s.path === t.path && (t.line === undefined || s.line === t.line)))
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
