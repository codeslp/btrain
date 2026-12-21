// Do not echo whole source lines or the caller's raw question.
function formatHit(hit, explain) {
  const label = hit.symbol ? " · " + hit.symbol : ""
  const location = `${hit.path}:${hit.line}  [${hit.kind}]${label}`
  if (!explain) return location
  return location + `\n  ${hit.basis} · ${hit.exact ? "literal" : "related terms"} · ${hit.matched.join(", ")}`
}

export function render(result) {
  const { counts, explanation } = result
  const lines = [`Local ${result.searchMode} · ${counts.scanned} files searched · behavior unverified`]
  if (explanation) lines.push(explanation)
  for (const hit of result.sources) lines.push(formatHit(hit, explanation))
  if (counts.matches > result.sources.length) {
    lines.push(`Showing ${result.sources.length} of ${counts.matches} matching files`)
  }
  for (const gap of result.gaps) lines.push("Gap: " + gap)
  if (result.alternatives.length) {
    lines.push("Related alternatives only (no exact hit observed)")
    for (const hit of result.alternatives) lines.push(formatHit(hit, explanation))
  }
  return lines.join("\n")
}
