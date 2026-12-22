// Version 1. Each inflected query term gets at most one alternate spelling.
export function spellings(task, terms, normalize) {
  const aliases = new Map()
  for (const raw of task.toLowerCase().match(/[a-z]{3,}(?:ed|ing)\b/g) ?? []) {
    const stem = raw.replace(/(?:ed|ing)$/, "")
    const term = normalize(raw)
    const alternate = normalize(stem + "e")
    if (term !== alternate && terms.includes(term)) aliases.set(term, alternate)
  }
  return aliases
}

export function boundedTerms(all, capacity) {
  if (all.length <= capacity) return all
  // Preserve both ends. Prefer distinctive long words over short connective words.
  const edge = Math.ceil(capacity / 4)
  const keep = new Set([...all.slice(0, edge), ...all.slice(-edge),
    ...[...all].sort((a, b) => b.length - a.length)])
  return [...keep].slice(0, capacity)
}
