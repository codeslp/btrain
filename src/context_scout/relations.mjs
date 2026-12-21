// Only classify syntax on a line already selected from current tracked bytes.
export function relation(line, symbol, query, kind) {
  if (kind !== "source" || /^\s*(?:\/\/|#|\*)/.test(line)) return
  if (symbol) return "definition"
  if (/^\s*(?:import\s|from\s.+\simport\s|(?:const|let|var)\s+.+?=\s*require\()/.test(line)) return "import"
  if (query.token && line.includes(query.literal + "(")) return "caller"
}
