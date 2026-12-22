import { question, observation, gap, ScoutError } from "./contract.mjs"

// Host-only accounting over permitted observations. Never run the named checks.
function eligibility(source, criterion, current, now) {
  if (!source.origin) return "unknown-origin"
  if (source.authority === "lead" || criterion.type !== source.type) return "unverified"
  if (criterion.type === "execution" && source.authority !== "host") return "unverified"
  if (criterion.checks.length && !criterion.checks.includes(source.check)) return "unverified"
  if (criterion.inputs.some(key => !Object.hasOwn(source.requires, key))) return "unverified"
  if (source.observedAt > now || (source.expiresAt !== null && now >= source.expiresAt)) return "stale"
  for (const [key, hash] of Object.entries(source.requires)) {
    if (!Object.hasOwn(current, key) || current[key] !== hash) return "stale"
  }
  return null
}

// Enumerate by cardinality, then input rank. A partial search never certifies minimality.
function select(rows, budget) {
  const target = new Set(rows.flatMap(row => row.keys))
  let best = [], covered = new Set(), attempts = 0
  function visit(start, remaining, chosen) {
    if (!remaining) {
      if (attempts >= budget) return true
      attempts++
      const keys = new Set(chosen.flatMap(row => row.keys))
      if (keys.size > covered.size) {
        best = chosen
        covered = keys
      }
      return covered.size === target.size
    }
    for (let i = start; i <= rows.length - remaining; i++) {
      if (visit(i + 1, remaining - 1, [...chosen, rows[i]])) return true
    }
    return false
  }
  for (let size = 1; size <= target.size; size++) {
    if (visit(0, size, [])) break
  }
  return { support: best.map(row => row.id), covered, attempts, exhausted: covered.size < target.size }
}

export function coverage({ task, observations, current, now, scanComplete = true, maxGroups = 16, maxSelections = 4096 }) {
  const { criteria } = question(task)
  if (!Array.isArray(observations) || observations.length > 256 || !Number.isSafeInteger(now) || now < 0 ||
      !Number.isInteger(maxGroups) || maxGroups < 1 || maxGroups > 32 ||
      !Number.isInteger(maxSelections) || maxSelections < 1 || maxSelections > 4096 ||
      typeof scanComplete !== "boolean" || !current || typeof current !== "object") {
    throw new ScoutError("Invalid coverage inputs or bounds")
  }
  const sources = Array.from(observations, value => observation(value, { criteria }))
  if (new Set(sources.map(source => source.id)).size !== sources.length) throw new ScoutError("Duplicate observation")
  const groups = new Map(), conflicts = new Set(), partial = new Set()
  const contrary = [], stale = new Set(), gaps = []
  for (const [rank, source] of sources.entries()) {
    const keys = []
    if (source.contradicts.length) contrary.push(source.id)
    for (const criterion of criteria) {
      const key = criterion.id
      const against = source.contradicts.includes(key)
      if (!against && !source.supports.includes(key)) continue
      const reason = eligibility(source, criterion, current, now)
      if (reason) {
        if (reason === "stale") stale.add(source.id)
        partial.add(key)
        gaps.push(gap(key, reason))
      } else if (against) conflicts.add(key)
      else keys.push(key)
    }
    if (!keys.length) continue
    const group = JSON.stringify([source.origin.id, source.origin.revision])
    if (!groups.has(group)) groups.set(group, [])
    const rows = groups.get(group)
    if (!rows.some(row => keys.every(key => row.keys.includes(key)))) rows.push({ id: source.id, keys, rank })
  }
  // Limit origins first, then restore input order across interleaved groups.
  const rows = [...groups.values()].slice(0, maxGroups).flat().sort((a, b) => a.rank - b.rank)
  const { support, covered, exhausted, attempts } = select(rows, maxSelections)
  const truncated = groups.size > maxGroups || exhausted
  const states = criteria.map(({ id, checks }) => {
    if (truncated) gaps.push(gap(id, "truncated"))
    if (!scanComplete) gaps.push(gap(id, "incomplete"))
    if (conflicts.has(id)) {
      gaps.push(gap(id, "contradicted"))
      return { id, checks, state: "contradicted" }
    }
    if (covered.has(id)) return { id, checks, state: "supported" }
    if (partial.has(id)) return { id, checks, state: "partial" }
    gaps.push(gap(id, "missing"))
    return { id, checks, state: "unknown" }
  })
  return { criteria: states, support, sources, contrary, stale: [...stale], gaps, attempts,
    complete: scanComplete && !truncated && states.every(item => item.state === "supported") }
}
